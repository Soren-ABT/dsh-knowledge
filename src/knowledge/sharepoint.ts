/**
 * SharePoint / OneDrive ingestion over Microsoft Graph.
 *
 * One `GraphClient` performs app-only (client-credentials) token acquisition,
 * site/drive resolution, delta paging, content download and per-item permission
 * snapshots. `syncSharePoint` owns the delta reconciliation loop and delegates
 * parsing/embedding to the service through {@link SharePointSyncHost}, so graph
 * documents travel the same parser/OCR/embedding path as panel uploads.
 *
 * The HTTP client is injectable so tests run against a fixture server and
 * deployments can route through a proxy by overriding `sharepointBaseUrl`.
 * @module dsh-knowledge/knowledge/sharepoint
 */

import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { GRAPH_CLOUDS, graphCloudOrigin } from './graph-clouds.js'
import { supportsDocument as isSupportedSharePointFile } from './parse.js'
import { sameAcl } from './publication.js'
import { decodeText } from './text-encoding.js'
import { sourceBufferBudget, type Capacity } from './shared-work.js'
import { readJsonResponse, readResponseBytes } from './response-body.js'
import type {
  SharePointAclEntry,
  SharePointResolvedDrive,
  SharePointSource,
  SharePointSyncItem,
  SharePointSyncResult,
} from './types.js'

export const DEFAULT_GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0'
export const DEFAULT_GRAPH_SCOPE = 'https://graph.microsoft.com/.default'
/** Hard ceilings keep one sync bounded; a truncated sync does not commit its cursor. */
export const SHAREPOINT_MAX_PAGES = 100
export const SHAREPOINT_MAX_ITEMS = 2_000
export const SHAREPOINT_MAX_FILE_BYTES = 50 * 1024 * 1024

export interface GraphAuthConfig {
  readonly tenantId: string
  readonly clientId: string
  readonly clientSecret: string
  /** Map synchronized Entra users and groups to Kerberos security identifiers. */
  readonly resolveDirectorySids?: boolean
  /** Graph root, e.g. `https://graph.microsoft.us/v1.0`; empty = public cloud. */
  readonly baseUrl?: string
  /** Token endpoint override; empty = login host for the configured Graph cloud. */
  readonly tokenUrl?: string
  /** Optional warning sink for non-fatal SPO issues (e.g. deleted principals). */
  readonly warn?: (message: string) => void
}

function graphFacet(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface GraphDriveItem {
  readonly id: string
  readonly name?: string
  readonly size?: number
  readonly eTag?: string
  readonly cTag?: string
  readonly file?: { readonly mimeType?: string }
  readonly folder?: unknown
  readonly deleted?: unknown
  readonly parentReference?: { readonly path?: string }
  readonly lastModifiedDateTime?: string
}

export interface GraphPermission {
  readonly link?: unknown
  readonly expirationDateTime?: string | null
  readonly invitation?: unknown
  readonly roles?: readonly string[]
  readonly grantedToV2?: GraphIdentitySet
  readonly grantedToIdentitiesV2?: readonly GraphIdentitySet[]
  readonly grantedTo?: GraphIdentitySet
  readonly grantedToIdentities?: readonly GraphIdentitySet[]
}

export interface GraphIdentitySet {
  readonly user?: { readonly id?: string; readonly displayName?: string; readonly userPrincipalName?: string }
  readonly group?: { readonly id?: string; readonly displayName?: string }
  readonly siteUser?: { readonly id?: string; readonly displayName?: string; readonly loginName?: string; readonly email?: string }
  readonly siteGroup?: { readonly id?: string; readonly displayName?: string; readonly loginName?: string }
}

interface GraphDeltaPage {
  readonly value?: readonly GraphDriveItem[]
  readonly nextLink?: string
  readonly deltaLink?: string
  readonly '@odata.nextLink'?: string
  readonly '@odata.deltaLink'?: string
}

function graphId(value: unknown, kind: 'site' | 'drive'): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    throw new Error(`Graph returned an invalid ${kind} ID`)
  }
  return value
}

interface GraphSite {
  readonly id: string
}

interface GraphDrive {
  readonly id: string
  readonly driveType?: string
  readonly sharePointIds?: { readonly siteId?: string }
}

/** One item passed to the service's normal ingest pipeline. */
export interface SharePointIngestInput {
  readonly baseId: string
  readonly driveId: string
  readonly siteId?: string
  readonly itemId: string
  readonly relPath: string
  readonly name: string
  readonly mimeType?: string
  readonly bytes: Uint8Array
  /** Drop the bounded download buffer once the original has been parsed. */
  readonly releaseBytes?: () => void
  readonly reconciliation?: string
  readonly eTag?: string
  /** Renew the version-bound grant after potentially long parsing or a pause. */
  readonly signal?: AbortSignal
  readonly grantEpoch?: AbortSignal
  readonly refreshGrant?: () => Promise<readonly SharePointAclEntry[]>
  readonly acl: readonly SharePointAclEntry[]
}

/** Service-side operations the delta loop needs. */
export interface SharePointSyncHost {
  reconciledFiles?(epoch: string): Array<{
    id: string
    path: string | undefined
    eTag?: string
    size?: number
    acl: readonly SharePointAclEntry[] | undefined
  }>
  findDocument(
    baseId: string,
    driveId: string,
    itemId: string,
    relPath: string,
  ): Promise<{ readonly id: string; readonly sourceHash?: string } | undefined>
  ingest(input: SharePointIngestInput): Promise<{
    readonly documentId: string
    readonly action: 'created' | 'updated' | 'unchanged'
    readonly reason?: string
  }>
  remove(baseId: string, documentId: string, signal?: AbortSignal): Promise<void>
  /** A failed refresh must not leave a previously granted item readable. */
  restrict?(driveId: string, itemId: string): Promise<void>
}

/** Internal sync report: the cursor is persisted by the service, never returned to readers. */
export interface SharePointSyncOutcome extends SharePointSyncResult {
  readonly continuation?: SharePointSource['continuation']
  readonly deltaToken?: string
  readonly deltaLink?: string
}

/** A discarded cursor is only actionable when it came from a delta page. */
export class GraphDeltaExpired extends Error {}
class GraphHttpError extends Error {
  constructor(readonly status: number) { super(`Graph request failed (${status})`) }
}

/** Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfterMs(header: string | null, fallbackMs = 1000): number | undefined {
  const retry = header?.trim()
  if (!retry) return fallbackMs
  if (/^\d+$/.test(retry)) return Number(retry) * 1000
  const ms = Date.parse(retry) - Date.now()
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined
}

// App credentials and bearer tokens must use TLS. Preserve local emulators.
function graphEndpoint(value: string, label: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Invalid ' + label) }
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.hash || url.search) {
    throw new Error(label + ' requires a credential-free HTTPS URL or loopback HTTP')
  }
  return url
}

/** Microsoft Graph HTTP client with an injectable transport. */
export class GraphClient {
  private readonly sidLookups = new Map<string, Promise<string | undefined>>()
  private cached: { token: string; expiresAt: number } | undefined

  constructor(
    private readonly config: GraphAuthConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly beforeRequest?: () => Promise<void>,
  ) {}

  private graphRoot(): string {
    return graphEndpoint(this.config.baseUrl?.trim() || DEFAULT_GRAPH_BASE_URL, 'SharePoint/Microsoft Graph base URL').href.replace(/\/+$/, '')
  }

  /** Graph scope for the configured cloud (public or sovereign). */
  private scope(): string {
    let url: URL
    try {
      url = new URL(this.graphRoot())
    } catch {
      throw new Error('Invalid SharePoint/Microsoft Graph base URL')
    }
    return `${url.origin}/.default`
  }

  /** Cached app-only token; refreshed one minute before expiry. */
  async token(): Promise<string> {
    if (this.cached !== undefined && this.cached.expiresAt > Date.now() + 60_000) return this.cached.token
    const { tenantId, clientId, clientSecret } = this.config
    if (tenantId.trim() === '' || clientId.trim() === '' || clientSecret === '') {
      throw new Error('SharePoint/OneDrive is not configured (tenant id, client id, client secret)')
    }
    const explicitTokenUrl = this.config.tokenUrl?.trim()
    const cloudOrigin = graphCloudOrigin(this.graphRoot())
    const expectedLogin = cloudOrigin ? GRAPH_CLOUDS.get(cloudOrigin)?.login : undefined
    if (explicitTokenUrl) {
      const tokenOrigin = graphEndpoint(explicitTokenUrl, 'SharePoint token URL').origin
      if (expectedLogin) {
        if ([...GRAPH_CLOUDS.values()].some(other => other.login === tokenOrigin && other.login !== expectedLogin)) {
          throw new Error('SharePoint token URL belongs to a different Microsoft Graph cloud than the configured base URL')
        }
      }
    } else if (!expectedLogin) {
      throw new Error('Custom SharePoint/Microsoft Graph base URL requires an explicit sharepointTokenUrl')
    }
    const tokenUrl = explicitTokenUrl
      || `${expectedLogin}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`
    await this.beforeRequest?.()
    const response = await this.fetchImpl(tokenUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        scope: this.scope(),
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`SharePoint sign-in failed (${response.status})`)
    }
    const body = await readJsonResponse<{ access_token?: unknown; expires_in?: unknown }>(response, undefined, AbortSignal.timeout(30_000))
    if (typeof body.access_token !== 'string' || body.access_token === '') {
      throw new Error('SharePoint sign-in returned no access token')
    }
    const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : 3600
    if (expiresIn <= 0) throw new Error('SharePoint sign-in returned an expired access token')
    this.cached = { token: body.access_token, expiresAt: Date.now() + expiresIn * 1000 }
    return body.access_token
  }

  /** A pause can outlast the token obtained before the request gate. */
  private async requestToken(): Promise<string> {
    for (;;) {
      await this.token()
      await this.beforeRequest?.()
      if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.token
    }
  }

  /** Check the authority before reading or committing an opaque server cursor. */
  validateCursor(path: string): string {
    let url: URL
    try { url = new URL(path) } catch { throw new Error('Graph pagination link is not a valid URL') }
    const origin = new URL(this.graphRoot()).origin
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin || url.username || url.password || url.hash) {
      throw new Error('Graph pagination link points outside the configured origin or carries unsupported credentials or a fragment')
    }
    return path
  }

  /** Retry one throttled Graph read within the original request deadline. */
  private async readGraph(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    const response = await this.fetchImpl(url, { ...init, signal })
    if (response.status !== 429) return response
    const wait = parseRetryAfterMs(response.headers.get('retry-after'), 1000)
    if (wait === undefined || wait > 15_000) return response
    await response.body?.cancel().catch(() => {})
    await delay(wait, undefined, { signal })
    signal.throwIfAborted()
    const token = await this.requestToken()
    signal.throwIfAborted()
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    return this.fetchImpl(url, { ...init, headers, signal })
  }

  /** GET a Graph path (relative) or an absolute next/delta link. */
  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    if (/^https?:\/\//i.test(path)) this.validateCursor(path)
    const token = await this.requestToken()
    const url = /^https?:\/\//i.test(path)
      ? path
      : `${this.graphRoot()}${path.startsWith('/') ? path : `/${path}`}`
    const timeout = AbortSignal.timeout(60_000)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await this.readGraph(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
    }, combined)
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new GraphHttpError(response.status)
    }
    return await readJsonResponse<T>(response, undefined, combined)
  }

  private acceptsDownload(target: URL): boolean {
    if (target.username || target.password || target.hash) return false
    const base = new URL(this.graphRoot())
    const cloud = GRAPH_CLOUDS.get(base.origin)
    if (!cloud) return target.origin === base.origin && target.protocol === base.protocol
    return target.protocol === 'https:' && !target.port
      && cloud.downloads.some(domain => target.hostname === domain || target.hostname.endsWith('.' + domain))
  }

  /** Download one item's bytes (`/content` validates Graph's redirect hop). */
  async downloadItem(
    driveId: string,
    itemId: string,
    signal?: AbortSignal,
    maximum = SHAREPOINT_MAX_FILE_BYTES,
    reserved = false,
  ): Promise<Uint8Array> {
    const token = await this.requestToken()
    const timeout = AbortSignal.timeout(120_000)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    let response = await this.readGraph(
      `${this.graphRoot()}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`,
      {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'manual',
      }, combined,
    )
    if ([301, 302, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      const url = location ? URL.parse(location) : null
      if (!url || !this.acceptsDownload(url)) {
        throw new Error('SharePoint returned an unexpected download host')
      }
      // Graph's signed redirect is itself the credential. Never forward the bearer token.
      response = await this.fetchImpl(url.href, { redirect: 'error', signal: combined })
    }
    if (response.status !== 200 || response.headers.has('content-range')) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`SharePoint download failed (${response.status})`)
    }
    return readResponseBytes(response, Math.min(maximum, SHAREPOINT_MAX_FILE_BYTES), combined, () =>
      maximum < SHAREPOINT_MAX_FILE_BYTES ? new Error('SharePoint response exceeds its reserved size or changed during download') :
      new Error(`SharePoint file exceeds the ${Math.round(SHAREPOINT_MAX_FILE_BYTES / 1024 / 1024)} MB limit`), reserved)
  }

  /** Resolve a stable identity once per sync.
   *  - Synced AD principals resolve to `sid:<onPremisesSecurityIdentifier>`.
   *  - Deleted principals (HTTP 404) are skipped with a warning rather than
   *    aborting the entire delta sync.
   *  - Cloud-only Entra groups (valid group with no on-prem SID) are retained
   *    as `entra:<uuid>` instead of being silently dropped to empty `acl: []`.
   *  - Explicit SharePoint `sitegroup:` / `siteuser:` principals are preserved. */
  private directorySid(kind: SharePointAclEntry['kind'], id: string, signal?: AbortSignal): Promise<string | undefined> {
    if (id.startsWith('sitegroup:') || id.startsWith('siteuser:')) return Promise.resolve(id)
    if (/^sid:S-1-5-21-(?:\d+-){3}\d+$/i.test(id)) return Promise.resolve(`sid:${id.slice(4).toUpperCase()}`)
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return Promise.resolve(undefined)
    const key = `${kind}:${id.toLowerCase()}`
    const previous = this.sidLookups.get(key)
    if (previous !== undefined) return previous
    const path = `/${kind === 'user' ? 'users' : 'groups'}/${id}?$select=id,onPremisesSecurityIdentifier`
    const lookup = this.get<{ id?: string; onPremisesSecurityIdentifier?: string | null }>(path, signal).then(object => {
      if (object.id?.toLowerCase() !== id.toLowerCase()) throw new Error('Graph returned a different directory object')
      const sid = object.onPremisesSecurityIdentifier
      if (typeof sid === 'string' && /^S-1-5-21-(?:\d+-){3}\d+$/i.test(sid)) return `sid:${sid.toUpperCase()}`
      // Cloud-only Entra group (no on-prem AD SID): retain its immutable Entra
      // group object ID rather than dropping the grant to an empty ACL.
      if (kind === 'group') return `entra:${id.toLowerCase()}`
      return undefined
    }).catch((error: unknown) => {
      if (error instanceof GraphHttpError && error.status === 404) {
        const warn = this.config.warn ?? ((message: string) => console.warn(message))
        warn(`dsh-knowledge: SharePoint permission references deleted ${kind} ${id} (HTTP 404); skipping principal`)
        return undefined
      }
      throw error
    })
    if (this.sidLookups.size >= 4096) this.sidLookups.delete(this.sidLookups.keys().next().value!)
    this.sidLookups.set(key, lookup)
    void lookup.catch(() => { if (this.sidLookups.get(key) === lookup) this.sidLookups.delete(key) })
    return lookup
  }

  async permissions(
    driveId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<readonly SharePointAclEntry[]> {
    let path: string | undefined = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/permissions`
    const permissions: GraphPermission[] = []
    const seen = new Set<string>()
    while (path) {
      if (seen.has(path) || seen.size >= SHAREPOINT_MAX_PAGES) throw new Error('Graph permission pagination did not finish')
      seen.add(path)
      const page: { value?: GraphPermission[]; '@odata.nextLink'?: string } = await this.get(path, signal)
      if (!Array.isArray(page.value)) throw new Error('Graph returned no permission list')
      permissions.push(...page.value)
      path = page['@odata.nextLink']
    }
    const entries = aclEntriesFromPermissions(permissions)
    if (!this.config.resolveDirectorySids) return entries
    const result: SharePointAclEntry[] = []
    for (let offset = 0; offset < entries.length; offset += 8) {
      const batch = entries.slice(offset, offset + 8)
      const sids = await Promise.all(batch.map(entry => this.directorySid(entry.kind, entry.principal, signal)))
      batch.forEach((entry, index) => {
        const sid = sids[index]
        if (sid !== undefined) result.push({ ...entry, principal: sid })
      })
    }
    return result
  }

  /**
   * Resolve a SharePoint site URL, a OneDrive UPN/personal-site URL, or an
   * explicit drive id to the site and default drive.
   */
  async resolveDrive(target: string): Promise<SharePointResolvedDrive> {
    const trimmed = target.trim()
    if (trimmed === '') throw new Error('Enter a SharePoint site URL or OneDrive account')
    const upn = oneDriveUpn(trimmed)
    if (upn !== undefined) {
      const drive = await this.get<GraphDrive>(`/users/${encodeURIComponent(upn)}/drive?$select=id,driveType,sharePointIds`)
      return {
        target: trimmed,
        siteId: graphId(drive?.sharePointIds?.siteId ?? `onedrive:${upn.toLowerCase()}`, 'site'),
        driveId: graphId(drive?.id, 'drive'),
        oneDrive: true,
      }
    }
    if (/^https?:\/\//i.test(trimmed)) {
      const url = new URL(trimmed)
      const sitePath = url.pathname.replace(/\/+$/, '')
      const host = encodeURIComponent(url.hostname)
      const siteAddress = sitePath === '' ? `${host}:/` : `${host}:${sitePath}:/`
      const site = await this.get<GraphSite>(`/sites/${siteAddress}?$select=id`)
      const siteId = graphId(site?.id, 'site')
      const drive = await this.get<GraphDrive>(`/sites/${encodeURIComponent(siteId)}/drive?$select=id,driveType,sharePointIds`)
      return {
        target: trimmed,
        siteId,
        driveId: graphId(drive?.id, 'drive'),
        oneDrive: drive.driveType === 'business' && /-my\.sharepoint(?:-mil)?\.(?:com|us|cn)$/i.test(url.hostname),
      }
    }
    const driveId = trimmed.replace(/^drive:/i, '')
    if (driveId === '') throw new Error('Enter a SharePoint site URL, OneDrive account, or drive id')
    const drive = await this.get<GraphDrive>(`/drives/${encodeURIComponent(driveId)}?$select=id,driveType,sharePointIds`)
    const resolved = graphId(drive?.id, 'drive')
    if (resolved !== driveId) throw new Error('Graph returned a different drive ID than requested')
    return {
      target: trimmed,
      siteId: graphId(drive.sharePointIds?.siteId ?? `drive:${resolved}`, 'site'),
      driveId: resolved,
      oneDrive: drive.driveType === 'business',
    }
  }
}

/** Map Graph permissions to durable ACL entries (deduplicated, strongest role kept). */
export function aclEntriesFromPermissions(permissions: readonly GraphPermission[]): SharePointAclEntry[] {
  const entries = new Map<string, SharePointAclEntry>()
  const rank: Record<SharePointAclEntry['permission'], number> = { read: 1, write: 2, full: 3 }
  for (const permission of permissions) {
    // Link possession, invitations and expiry are not durable directory grants.
    if (permission.link != null || permission.invitation != null || permission.expirationDateTime != null) continue
    const role = roleOf(permission.roles ?? [])
    if (role === undefined) continue
    const identities = [
      ...(permission.grantedToIdentitiesV2 ?? []),
      ...(permission.grantedToIdentities ?? []),
      ...(permission.grantedToV2 !== undefined ? [permission.grantedToV2] : []),
      ...(permission.grantedTo !== undefined ? [permission.grantedTo] : []),
    ]
    for (const identity of identities) {
      // Group display names are not unique. A label alone cannot grant access.
      pushEntry(entries, 'user', identity.user?.id, role, rank)
      pushEntry(entries, 'user', identity.user?.userPrincipalName, role, rank)
      pushEntry(entries, 'group', identity.group?.id, role, rank)
      // SharePoint site-scoped principals (siteUser / siteGroup) are commonly
      // returned in grantedToV2 when directory user/group objects are absent.
      if (identity.siteUser !== undefined) {
        pushEntry(entries, 'user', identity.siteUser.email, role, rank)
        const siteUserLogin = extractClaimPrincipal(identity.siteUser.loginName)
        if (siteUserLogin !== undefined) {
          pushEntry(entries, 'user', siteUserLogin, role, rank)
        } else if (identity.user?.id === undefined && identity.user?.userPrincipalName === undefined
          && identity.siteUser.email === undefined && identity.siteUser.id?.trim()) {
          pushEntry(entries, 'user', `siteuser:${identity.siteUser.id.trim()}`, role, rank)
        }
      }
      if (identity.siteGroup !== undefined) {
        const siteGroupLogin = extractClaimPrincipal(identity.siteGroup.loginName)
        if (siteGroupLogin !== undefined) {
          pushEntry(entries, 'group', siteGroupLogin, role, rank)
        } else if (identity.group?.id === undefined && identity.siteGroup.id?.trim()) {
          pushEntry(entries, 'group', `sitegroup:${identity.siteGroup.id.trim()}`, role, rank)
        }
      }
    }
  }
  return [...entries.values()]
}

/** Extract a durable principal from a SharePoint claims loginName (e.g.
 *  `i:0#.f|membership|alice@contoso.com` -> `alice@contoso.com`,
 *  `c:0t.c|tenant|<entra-group-uuid>` -> `<entra-group-uuid>`). */
function extractClaimPrincipal(loginName: string | undefined): string | undefined {
  const trimmed = loginName?.trim()
  if (!trimmed) return undefined
  const pipe = trimmed.lastIndexOf('|')
  const value = (pipe >= 0 ? trimmed.slice(pipe + 1) : trimmed).trim()
  if (!value) return undefined
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) return value
  if (/^[^/@\s]+@[^/@\s]+\.[^/@\s]+$/.test(value)) return value
  if (/^S-1-5-21-(?:\d+-){3}\d+$/i.test(value)) return `sid:${value.toUpperCase()}`
  return undefined
}

function pushEntry(
  entries: Map<string, SharePointAclEntry>,
  kind: SharePointAclEntry['kind'],
  principal: string | undefined,
  permission: SharePointAclEntry['permission'],
  rank: Record<SharePointAclEntry['permission'], number>,
): void {
  const id = principal?.trim()
  if (id === undefined || id === '') return
  const key = `${kind}\u0000${id.toLowerCase()}`
  const current = entries.get(key)
  if (current === undefined || rank[permission] > rank[current.permission]) {
    entries.set(key, { kind, principal: id, permission })
  }
}

function roleOf(roles: readonly string[]): SharePointAclEntry['permission'] | undefined {
  const normalized = roles.map(role => role.toLowerCase())
  if (normalized.includes('owner') || normalized.includes('fullcontrol')) return 'full'
  if (normalized.includes('write')) return 'write'
  if (normalized.includes('read')) return 'read'
  return undefined
}

/** URL slugs are opaque Graph site paths. Only literal addresses are UPNs. */
export function oneDriveUpn(target: string): string | undefined {
  return /^[^/@\s]+@[^/@\s]+\.[^/@\s]+$/.test(target) ? target : undefined
}

/** Drive-relative path of a delta item; `name` alone when the parent is unknown. */
export function sharePointRelPath(item: GraphDriveItem): string | undefined {
  if (item.name === undefined || item.name === '') return undefined
  const parent = item.parentReference?.path ?? ''
  const marker = parent.indexOf(':')
  if (marker < 0) return item.name
  const inner = parent.slice(marker + 1).replace(/^\/+|\/+$/g, '')
  return inner === '' ? item.name : `${inner}/${item.name}`
}

/** Whether an item's name is a format the knowledge pipeline accepts. */
export { isSupportedSharePointFile }

function blankTextSource(name: string, bytes: Uint8Array, mime?: string): boolean {
  if (!bytes.length || !/\.(?:txt|md|markdown|mdx|csv|json|log)$/i.test(name)) return false
  if (bytes[0]! > 32 && bytes[0]! < 127 && !mime?.toLowerCase().includes('charset')) return false
  return !decodeText(bytes, mime).trim()
}

export interface SharePointSyncOptions {
  readonly baseId: string
  readonly source: SharePointSource
  readonly client: GraphClient
  readonly host: SharePointSyncHost
  readonly checkpoint?: () => Promise<void>
  readonly processingEpoch?: () => AbortSignal
  readonly signal?: AbortSignal
  readonly directorySids?: boolean
  readonly report?: SharePointSyncItem[]
  readonly counts?: Record<'created' | 'updated' | 'unchanged' | 'deleted' | 'failed', number>
  readonly enumeration?: { pages: number; items: number }
  readonly maxPages?: number
  readonly maxItems?: number
  readonly sourceBudget?: Capacity
  readonly maxFileBytes?: number
}

/**
 * Reconcile one graph-backed base with its drive.
 */
export async function syncSharePoint(options: SharePointSyncOptions): Promise<SharePointSyncOutcome> {
  const { baseId, source, client, host, signal } = options
  const maxPages = options.maxPages ?? SHAREPOINT_MAX_PAGES
  const maxItems = options.maxItems ?? SHAREPOINT_MAX_ITEMS
  const maxFileBytes = Math.min(options.maxFileBytes ?? Infinity, SHAREPOINT_MAX_FILE_BYTES)
  const startedAt = Date.now()
  const report: SharePointSyncItem[] = options.report ?? []
  const counts = options.counts ?? { created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0 }
  const enumeration = options.enumeration ?? { pages: 0, items: 0 }
  let truncated = false
  let deltaLink: string | undefined
  let path: string | undefined = source.deltaLink ?? (source.deltaToken !== undefined && source.deltaToken !== ''
    ? `/drives/${encodeURIComponent(source.driveId)}/root/delta?token=${encodeURIComponent(source.deltaToken)}`
    : `/drives/${encodeURIComponent(source.driveId)}/root/delta`)

  const incremental = !!(source.deltaLink || source.deltaToken) && !source.reconciliation
  const itemUrl = (id: string) => `/drives/${encodeURIComponent(source.driveId)}/items/${encodeURIComponent(id)}?$select=id,name,eTag,file,folder,size,parentReference`
  const readGrant = async (id: string) => {
    for (;;) {
      await options.checkpoint?.()
      const epoch = options.processingEpoch?.()
      if (epoch?.aborted) continue
      const acl = await client.permissions(source.driveId, id, signal)
      await options.checkpoint?.()
      if (epoch?.aborted) continue
      const checked = await client.get<GraphDriveItem>(itemUrl(id), signal)
      await options.checkpoint?.()
      if (!epoch?.aborted) return { checked, acl, epoch }
    }
  }
  const directorySids = options.directorySids === true
  const resume = source.continuation?.directorySids === directorySids ? source.continuation : undefined
  const unresolved = new Map((resume?.unresolved ?? []).map(entry => [entry.id, entry.file] as const))
  let unknownRetry = resume?.retry === true && resume.unresolved === undefined
  const failedRows = new Map<string, number>()
  counts.failed = 0
  const clearItem = (id: string) => {
    unresolved.delete(id)
    const row = failedRows.get(id)
    if (row !== undefined) {
      report[row] = { path: report[row]!.path, action: 'skipped', reason: 'Superseded by a later change to the same item' }
      failedRows.delete(id)
      counts.failed = failedRows.size
    }
  }
  const failItem = (item: GraphDriveItem, path: string, error: unknown) => {
    const file = !!item.file || unresolved.get(item.id) === true
    clearItem(item.id)
    if (!item.id || item.id.length > 512 || unresolved.size >= 2048) unknownRetry = true
    else unresolved.set(item.id, file)
    failedRows.set(item.id, report.length)
    counts.failed = failedRows.size
    report.push({ path, action: 'failed', error: errorMessage(error) })
  }
  let offset = resume?.offset ?? 0
  let prefixHash = resume?.prefixHash
  if (resume) path = resume.path
  let folderCheck = resume?.folderCheck ?? (resume ? 'required' : 'empty')
  let verifiedThrough = resume?.verifiedThrough
  const visited = new Set<string>()
  const pageHash = (url: string) => createHash('sha256').update(url).digest('hex')
  let cycle = resume?.cycle ?? { anchor: pageHash(path), distance: 0, span: 1 }
  const digest = (items: readonly GraphDriveItem[]) => createHash('sha256').update(JSON.stringify(items.map(item => [
    item.id, item.name, item.parentReference?.path, item.eTag, item.cTag, item.lastModifiedDateTime,
    item.size, graphFacet(item.file), item.file?.mimeType, graphFacet(item.folder), graphFacet(item.deleted),
  ]))).digest('hex')

  if (!incremental && verifiedThrough !== undefined) {
    deltaLink = path
    path = undefined
  }
  while (path !== undefined && path !== '') {
    if (enumeration.pages >= maxPages || enumeration.items >= maxItems) {
      truncated = true
      break
    }
    await options.checkpoint?.()
    visited.add(path)
    let page: GraphDeltaPage
    enumeration.pages++
    try { page = await client.get<GraphDeltaPage>(path, signal) } catch (error) {
      if (error instanceof GraphHttpError && error.status === 410) throw new GraphDeltaExpired('Graph requires a fresh drive enumeration')
      throw error
    }
    if (!Array.isArray(page.value)) throw new Error('Graph returned no delta items')
    const items = page.value
    if (items.some(item => typeof item?.id !== 'string' || !item.id.trim())) {
      throw new GraphDeltaExpired('Graph returned a change without a drive item ID')
    }
    if (offset > 0 && (offset > items.length || digest(items.slice(0, offset)) !== prefixHash)) {
      throw new GraphDeltaExpired('Graph changed a partially processed page')
    }
    for (let i = offset; i < items.length; i++) {
      const item = items[i]!
      if (enumeration.items >= maxItems) {
        truncated = true
        offset = i
        prefixHash = digest(items.slice(0, i))
        break
      }
      await options.checkpoint?.()
      enumeration.items += 1
      let relPath = sharePointRelPath(item)
      const folder = graphFacet(item.folder)
      const deleted = graphFacet(item.deleted)
      const handleFolder = () => {
        if (incremental) throw new GraphDeltaExpired('A folder changed; its descendants need fresh paths and grants')
        if (folderCheck === 'files') folderCheck = 'required'
        clearItem(item.id)
      }
      if (folder) { handleFolder(); continue }
      await host.restrict?.(source.driveId, item.id)
      let itemPath = relPath ?? item.name ?? item.id
      const withdraw = async (reason?: string) => {
        try {
          const existing = await host.findDocument(baseId, source.driveId, item.id, relPath ?? '')
          if (existing) {
            await host.remove(baseId, existing.id)
            counts.deleted++
            report.push({ path: itemPath, action: 'deleted', documentId: existing.id, ...(reason && { reason }) })
          } else if (reason) report.push({ path: itemPath, action: 'skipped', reason })
          clearItem(item.id)
          return !!existing
        } catch (error) {
          await host.restrict?.(source.driveId, item.id)
          failItem(item, itemPath, error)
          return true
        }
      }
      if (deleted) {
        const knownFile = !!item.file || unresolved.get(item.id) === true
        if (!await withdraw() && !knownFile) handleFolder()
        continue
      }
      try {
        const current = await client.get<GraphDriveItem>(itemUrl(item.id), signal)
        if (current.id === item.id && graphFacet(current.folder)) {
          handleFolder()
          continue
        }
        if (current.id !== item.id || !current.file || !graphFacet(current.file) || !current.name
          || typeof current.eTag !== 'string' || !current.eTag.trim()) {
          throw new Error('SharePoint item is unavailable or has no verifiable version')
        }
        relPath = sharePointRelPath(current) ?? current.name
        itemPath = relPath
        if (current.size !== undefined && (!Number.isSafeInteger(current.size) || current.size < 0)) {
          throw new Error('SharePoint returned an invalid file size')
        }
        if (current.size === 0) {
          await withdraw('Empty file')
          continue
        }
        if (!isSupportedSharePointFile(current.name) || (current.size ?? 0) > maxFileBytes) {
          await withdraw(!isSupportedSharePointFile(current.name) ? 'Unsupported file type' : `File exceeds the ${maxFileBytes} byte sync limit`)
          continue
        }
        let downloaded: number
        const checkLength = (size: number | undefined) => {
          if (size !== undefined && size !== downloaded) throw new Error('SharePoint download length does not match the current file')
        }
        let grantEpoch: AbortSignal | undefined
        const refreshGrant = async () => {
          const { checked, acl, epoch } = await readGrant(item.id)
          if (checked.id !== current.id || checked.eTag !== current.eTag || checked.name !== current.name
            || !graphFacet(checked.file) || sharePointRelPath(checked) !== sharePointRelPath(current)) {
            throw new Error('SharePoint item changed during synchronization')
          }
          checkLength(checked.size)
          grantEpoch = epoch
          return acl
        }
        await options.checkpoint?.()
        const budget = options.sourceBudget ?? sourceBufferBudget
        const known = current.size
        if (known !== undefined && known > budget.limit) throw new Error('SharePoint source exceeds DSH_KNOWLEDGE_SOURCE_BUFFER_MIB')
        const maximum = Math.min(maxFileBytes, budget.limit, known ?? Infinity)
        const release = await budget.acquire(Math.max(1, maximum), signal)
        let body: Uint8Array | undefined
        const releaseBytes = () => { body = undefined; release() }
        let result: Awaited<ReturnType<SharePointSyncHost['ingest']>>
        try {
          await options.checkpoint?.()
          body = await client.downloadItem(source.driveId, item.id, signal, maximum, true)
          if (body.byteLength > maximum) throw new Error('SharePoint download exceeded its reservation')
          downloaded = body.byteLength
          checkLength(known)
          const acl = await refreshGrant()
          if (blankTextSource(current.name, body, current.file.mimeType)) {
            await withdraw('Blank text file')
            continue
          }
          result = await host.ingest({
            baseId, driveId: source.driveId,
            ...(source.siteId !== undefined ? { siteId: source.siteId } : {}),
            itemId: item.id, relPath,
            reconciliation: source.reconciliation, eTag: current.eTag, name: current.name, refreshGrant, grantEpoch,
            ...(current.file.mimeType !== undefined ? { mimeType: current.file.mimeType } : {}),
            get bytes() { if (!body) throw new Error('SharePoint download was released'); return body },
            releaseBytes, acl,
          })
        } finally { releaseBytes() }
        clearItem(item.id)
        if (!incremental && folderCheck === 'empty') folderCheck = 'files'
        counts[result.action]++
        report.push({ path: itemPath, action: result.action, documentId: result.documentId, ...(result.reason && { reason: result.reason }) })
      } catch (error) {
        if (error instanceof GraphDeltaExpired) throw error
        await host.restrict?.(source.driveId, item.id)
        failItem(item, itemPath, error)
      }
    }
    if (truncated) break
    offset = 0
    prefixHash = undefined
    const next: string | undefined = page.nextLink ?? page['@odata.nextLink']
    if (next !== undefined && next !== '') {
      path = /^https?:\/\//i.test(next) ? client.validateCursor(next) : next
      const digest = pageHash(path)
      if (visited.has(path) || cycle.anchor === digest) {
        throw new Error('Graph returned a repeated delta page. Check drive pagination and retry sync.')
      }
      const distance = cycle.distance + 1
      cycle = distance >= cycle.span
        ? { anchor: digest, distance: 0, span: cycle.span * 2 }
        : { ...cycle, distance }
      continue
    }
    deltaLink = page.deltaLink ?? page['@odata.deltaLink']
    path = undefined
  }

  const { created, updated, unchanged, deleted, failed } = counts
  const retry = unknownRetry || unresolved.size > 0
  const pendingRetries = unknownRetry
    ? new Set([...unresolved.keys(), ...failedRows.keys()]).size : unresolved.size
  const validLink = typeof deltaLink === 'string' && /^https?:\/\//i.test(deltaLink) ? client.validateCursor(deltaLink) : undefined
  if (validLink && !retry && !incremental && folderCheck === 'required') {
    if (!source.reconciliation || !host.reconciledFiles) {
      throw new GraphDeltaExpired('A folder changed after staging files. Restart synchronization.')
    }
    const staged = host.reconciledFiles(source.reconciliation)
    staged.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    for (const file of staged) {
      if (file.id <= (verifiedThrough ?? '')) continue
      if (enumeration.items >= maxItems) {
        truncated = true
        path = validLink
        verifiedThrough ??= ''
        break
      }
      enumeration.items++
      const { checked, acl } = await readGrant(file.id)
      if (!file.eTag || checked.eTag !== file.eTag || checked.id !== file.id || !graphFacet(checked.file) || !file.path
        || (checked.size !== undefined && file.size !== undefined && checked.size !== file.size)
        || sharePointRelPath(checked) !== file.path || !sameAcl(file.acl, acl)) {
        throw new GraphDeltaExpired('A staged file changed after a folder event. Restart synchronization.')
      }
      verifiedThrough = file.id
    }
  }
  const continuation = truncated && path ? { path, offset, prefixHash, cycle, retry, directorySids,
    ...(!incremental ? { folderCheck, verifiedThrough } : {}),
    ...(!unknownRetry && retry ? { unresolved: [...unresolved].map(([id, file]) => ({ id, file })) } : {}) } : undefined
  const deltaToken = validLink ? deltaTokenOf(validLink) : undefined
  const finishedAt = Date.now()
  return {
    baseId,
    status: retry || truncated || validLink === undefined ? 'partial' : created + updated + deleted > 0 ? 'synced' : 'unchanged',
    created,
    updated,
    unchanged,
    deleted,
    failed,
    pendingRetries,
    ...(unknownRetry && { pendingRetriesLowerBound: true }),
    deltaCommitted: !retry && !truncated && validLink !== undefined,
    ...(continuation ? { continuation } : {}),
    truncated,
    startedAt,
    finishedAt,
    items: report,
    ...(deltaToken !== undefined ? { deltaToken } : {}),
    ...(validLink ? { deltaLink: validLink } : {}),
  }
}

function deltaTokenOf(deltaLink: string): string | undefined {
  try {
    const url = new URL(deltaLink)
    return url.searchParams.get('token')
      ?? url.searchParams.get('$deltaToken')
      ?? url.searchParams.get('$deltatoken')
      ?? undefined
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** SHA-256 of downloaded bytes (used by the service for change detection). */
export function sharePointItemDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
