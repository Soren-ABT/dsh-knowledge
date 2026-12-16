import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as oauth from 'oauth4webapi'
import { decodeText } from './text-encoding.js'
import { sourceBufferBudget } from './source-files.js'
import { OneDriveError, OneDriveGraph, type DelegatedOneDriveReader, type OneDriveFile, type OneDriveFolder } from './onedrive-graph.js'
import type { SessionUser } from './auth/session.js'
import type { KnowledgeDocument } from './types.js'
import type { SharePointSyncHost } from './sharepoint.js'

export const ONE_DRIVE_CALLBACK = '/knowledge/onedrive/callback'
const scope = 'https://graph.microsoft.com/Files.Read'
const microsoft: oauth.AuthorizationServer = {
  issuer: 'https://login.microsoftonline.com/common/v2.0',
  authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
}

interface OAuthConfig { clientId: string; origin: string }

export function oneDriveConfig(): OAuthConfig | undefined {
  const clientId = process.env.DSH_KNOWLEDGE_ONEDRIVE_CLIENT_ID?.trim()
  const origin = process.env.DSH_KNOWLEDGE_ONEDRIVE_ORIGIN?.trim()
  const url = origin ? URL.parse(origin) : null
  if (!clientId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(clientId) || !url || url.origin !== origin
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) return undefined
  return { clientId, origin: url.origin }
}

interface SourceHost {
  bind(user: SessionUser, fingerprint: string, name: string, signal: AbortSignal): Promise<{ baseId: string; sourceId: string }>
  open(baseId: string, sourceId: string): {
    rows: readonly KnowledgeDocument[]
    healthy(doc: KnowledgeDocument, signal: AbortSignal): Promise<boolean>
    ingest: SharePointSyncHost['ingest']
    remove: SharePointSyncHost['remove']
    restrict: NonNullable<SharePointSyncHost['restrict']>
  }
}

interface Pending {
  readonly config: OAuthConfig
  readonly state: string
  readonly verifier: string
  readonly deadline: number
}

interface Connection {
  readonly user: SessionUser
  readonly controller: AbortController
  pending?: Pending
  token?: string
  graph?: DelegatedOneDriveReader
  drive?: Awaited<ReturnType<DelegatedOneDriveReader['drive']>>
  preview?: OneDriveFolder
  binding?: { baseId: string; sourceId: string; folder: OneDriveFolder }
  expires?: ReturnType<typeof setTimeout>
  task?: Promise<unknown>
}

export interface OneDriveStatus {
  enabled: boolean
  phase: 'idle' | 'authorizing' | 'connected' | 'bound'
  account?: string
  kind?: 'personal' | 'business'
  folder?: string
  baseId?: string
  syncing?: boolean
}

export interface OneDriveSyncResult {
  created: number
  updated: number
  unchanged: number
  removed: number
  skipped: number
  failed: number
  elapsedMs: number
}

function localFile(row: KnowledgeDocument): OneDriveFile | undefined {
  const { sharePointItemId: id, sharePointPath: path, sharePointETag: eTag, fileName: name, fileSize: size, mimeType } = row
  return !row.sharePointWithheld && id && path && eTag && name && size
    ? { id, path, eTag, name, size, mimeType }
    : undefined
}

function sameFile(current: OneDriveFile, stored: OneDriveFile | undefined) {
  return stored !== undefined && current.id === stored.id && current.path === stored.path
    && current.eTag === stored.eTag && current.name === stored.name && current.size === stored.size
}

/** Process-local delegated state. A cookie session owns both OAuth and every grant. */
export class OneDriveConnector {
  private active?: Connection
  private draining?: Promise<unknown>

  constructor(
    private readonly host: SourceHost,
    private readonly shutdown: AbortSignal,
    private readonly makeReader: (token: () => string) => DelegatedOneDriveReader = token => new OneDriveGraph(token),
  ) {
    shutdown.addEventListener('abort', () => { if (this.active) this.close(this.active) }, { once: true })
  }

  private owned(user: SessionUser | undefined): Connection | undefined {
    const connection = this.active
    return user && connection?.user === user && !connection.controller.signal.aborted ? connection : undefined
  }

  private close(connection: Connection) {
    if (this.active === connection) this.active = undefined
    clearTimeout(connection.expires)
    connection.pending = undefined
    connection.token = undefined
    connection.controller.abort()
    if (connection.task) {
      const task = connection.task
      this.draining = task
      void task.finally(() => { if (this.draining === task) this.draining = undefined }).catch(() => {})
    }
  }

  status(user: SessionUser): OneDriveStatus {
    const active = this.owned(user)
    if (!active?.drive) return { enabled: !!oneDriveConfig(), phase: active ? 'authorizing' : 'idle' }
    return { enabled: true, phase: active.binding ? 'bound' : 'connected', account: active.drive.account, kind: active.drive.kind,
      folder: active.binding?.folder.path ?? active.preview?.path, baseId: active.binding?.baseId, syncing: active.task !== undefined }
  }

  async start(user: SessionUser, session: AbortSignal, request: AbortSignal) {
    const config = oneDriveConfig()
    if (!config || session.aborted) throw new OneDriveError(403, 'A signed-in Knowledge session and OneDrive configuration are required.')
    if (this.draining || this.active) throw new OneDriveError(409, 'Finish or disconnect the current OneDrive connection first.')
    request.throwIfAborted()
    this.shutdown.throwIfAborted()
    const verifier = oauth.generateRandomCodeVerifier()
    const state = oauth.generateRandomState()
    const controller = new AbortController()
    const connection: Connection = { user, controller, pending: { config, state, verifier, deadline: Date.now() + 5 * 60_000 } }
    this.active = connection
    session.addEventListener('abort', () => this.close(connection), { once: true, signal: controller.signal })
    connection.expires = setTimeout(() => this.close(connection), 5 * 60_000)
    connection.expires.unref()
    try {
      const url = new URL(microsoft.authorization_endpoint!)
      url.search = new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.origin + ONE_DRIVE_CALLBACK, response_type: 'code',
        response_mode: 'fragment', scope, state, code_challenge_method: 'S256',
        code_challenge: await oauth.calculatePKCECodeChallenge(verifier), prompt: 'select_account',
      }).toString()
      AbortSignal.any([request, controller.signal]).throwIfAborted()
      return { url: url.href }
    } catch (error) {
      this.close(connection)
      throw error
    }
  }

  async complete(user: SessionUser, callback: unknown, request: AbortSignal) {
    const connection = this.owned(user)
    const pending = connection?.pending
    if (!connection || !pending || pending.deadline <= Date.now() || typeof callback !== 'string' || callback.length > 12_000) {
      throw new OneDriveError(400, 'OneDrive sign-in expired. Start again from Knowledge.')
    }
    const client = { client_id: pending.config.clientId }
    const input = new URLSearchParams(callback)
    // A stale or forwarded callback must not consume another request's state.
    if (input.getAll('state').length !== 1 || input.get('state') !== pending.state) throw new OneDriveError(400, 'OneDrive sign-in could not be matched to this Knowledge session.')
    connection.pending = undefined
    const signal = AbortSignal.any([connection.controller.signal, request, AbortSignal.timeout(30_000)])
    try {
      const parameters = oauth.validateAuthResponse(microsoft, client, input, pending.state)
      const response = await oauth.authorizationCodeGrantRequest(microsoft, client, oauth.None(), parameters,
        pending.config.origin + ONE_DRIVE_CALLBACK, pending.verifier, { signal })
      const result = await oauth.processAuthorizationCodeResponse(microsoft, client, response)
      if (!hasReadScope(result.scope) || result.token_type !== 'bearer' || !result.expires_in || result.expires_in <= 0) {
        throw new OneDriveError(403, 'Microsoft did not grant the expected Files.Read access.')
      }
      signal.throwIfAborted()
      const expiresAt = Date.now() + Math.min(3_600, result.expires_in) * 1_000
      connection.token = result.access_token
      connection.graph = this.makeReader(() => {
        if (!connection.token || connection.controller.signal.aborted) throw new OneDriveError(401, 'Reconnect OneDrive.')
        return connection.token
      })
      connection.drive = await connection.graph.drive(signal)
      signal.throwIfAborted()
      clearTimeout(connection.expires)
      connection.expires = setTimeout(() => this.close(connection), Math.max(1, expiresAt - Date.now()))
      connection.expires.unref()
      return this.status(user)
    } catch (error) {
      this.close(connection)
      if (error instanceof OneDriveError) throw error
      if (error instanceof oauth.AuthorizationResponseError || error instanceof oauth.ResponseBodyError) {
        throw new OneDriveError(403, 'Microsoft declined OneDrive authorization. Check the account, app registration, and any organization consent requirements.')
      }
      throw new OneDriveError(502, 'Microsoft OneDrive sign-in could not be completed.')
    }
  }

  async preview(user: SessionUser, path: unknown, request: AbortSignal) {
    const connection = this.connected(user)
    if (connection.binding || connection.task) throw new OneDriveError(409, 'Disconnect before selecting another OneDrive folder.')
    connection.preview = undefined
    const work = async () => {
      const signal = AbortSignal.any([connection.controller.signal, request])
      const folder = await connection.graph.folder(connection.drive.id, path, signal)
      signal.throwIfAborted()
      connection.preview = folder
      return this.status(user)
    }
    return this.track(connection, work)
  }

  async bind(user: SessionUser, request: AbortSignal) {
    const connection = this.connected(user)
    const preview = connection.preview
    if (!preview || connection.binding || connection.task) throw new OneDriveError(409, 'Preview the folder before confirming it.')
    return this.track(connection, async () => {
      const signal = AbortSignal.any([connection.controller.signal, request])
      const current = await connection.graph.folder(connection.drive.id, preview.path, signal)
      if (current.folderId !== preview.folderId) throw new OneDriveError(409, 'The OneDrive folder changed. Preview it again.')
      const fingerprint = createHash('sha256').update(JSON.stringify([current.driveId, current.folderId])).digest('hex')
      const binding = await this.host.bind(user, fingerprint, `OneDrive · ${current.path.split('/').at(-1)}`, signal)
      signal.throwIfAborted()
      connection.binding = { ...binding, folder: current }
      return this.status(user)
    })
  }

  allowsBase(user: SessionUser | undefined, baseId: string): boolean {
    return this.owned(user)?.binding?.baseId === baseId
  }

  baseSignal(baseId: string): AbortSignal | undefined {
    return this.active?.binding?.baseId === baseId ? this.active.controller.signal : undefined
  }

  async allowsFile(user: SessionUser | undefined, row: KnowledgeDocument, request?: AbortSignal): Promise<boolean> {
    const connection = this.owned(user), binding = connection?.binding, file = localFile(row)
    if (!connection?.graph || !binding || binding.baseId !== row.baseId || binding.sourceId !== row.sharePointDriveId || !file) return false
    const signal = request ? AbortSignal.any([request, connection.controller.signal]) : connection.controller.signal
    try {
      await connection.graph.verify(binding.folder, file, signal)
      return !signal.aborted && this.allowsBase(user, row.baseId)
    } catch (error) {
      if (error instanceof OneDriveError && error.status === 401) this.close(connection)
      return false
    }
  }

  async sync(user: SessionUser, request: AbortSignal): Promise<OneDriveSyncResult> {
    const connection = this.connected(user)
    const binding = connection.binding
    if (!binding || connection.task) throw new OneDriveError(409, 'Confirm a folder and wait for the current OneDrive operation to finish.')
    return this.track(connection, async () => {
      const started = Date.now()
      const signal = AbortSignal.any([connection.controller.signal, request, AbortSignal.timeout(15 * 60_000)])
      const host = this.host.open(binding.baseId, binding.sourceId)
      let scan
      try {
        const drive = await connection.graph.drive(signal)
        if (drive.id !== binding.folder.driveId || drive.kind !== connection.drive.kind) {
          this.close(connection)
          throw new OneDriveError(409, 'The Microsoft account changed. Reconnect OneDrive.')
        }
        scan = await connection.graph.scan(binding.folder, signal)
      } catch (error) {
        if (error instanceof OneDriveError && [401, 403, 404].includes(error.status)) this.close(connection)
        throw error
      }
      if (scan.files.reduce((size, file) => size + file.size, 0) > 250 * 1024 * 1024) {
        throw new OneDriveError(413, 'The OneDrive folder exceeds the 250 MiB demo limit.')
      }
      const result = { created: 0, updated: 0, unchanged: 0, removed: 0, skipped: scan.skipped, failed: 0, elapsedMs: 0 }
      const byId = new Map(host.rows.map(row => [row.sharePointItemId, row]))
      const files = new Map(scan.files.map(file => [file.id, file]))
      // Reconcile only after the entire listing passed validation. Until then,
      // every read still checks the live item and its committed revision.
      for (const row of host.rows) {
        signal.throwIfAborted()
        const file = files.get(row.sharePointItemId!)
        if (!file) {
          await host.remove(binding.baseId, row.id, signal)
          result.removed++
        } else if (!sameFile(file, localFile(row))) {
          await host.restrict(binding.sourceId, file.id)
        }
      }
      for (const file of files.values()) {
        signal.throwIfAborted()
        const old = byId.get(file.id)
        if (old && sameFile(file, localFile(old)) && await host.healthy(old, signal)) { result.unchanged++; continue }
        const release = await sourceBufferBudget.acquire(file.size, signal)
        try {
          const bytes = await connection.graph.download(binding.folder, file, signal)
          if ((/^text\//i.test(file.mimeType ?? '') || /\.(?:txt|md|markdown|mdx|log|csv|json)$/i.test(file.name)) && !decodeText(bytes, file.mimeType).trim()) {
            if (old) { await host.remove(binding.baseId, old.id, signal); result.removed++ }
            result.skipped++
            continue
          }
          const indexed = await host.ingest({
            baseId: binding.baseId, driveId: binding.sourceId, itemId: file.id, relPath: file.path, name: file.name,
            mimeType: file.mimeType, bytes, eTag: file.eTag, acl: [], signal,
            refreshGrant: async () => { await connection.graph.verify(binding.folder, file, signal); return [] },
          })
          result[indexed.action]++
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof OneDriveError && error.status === 401) { this.close(connection); throw error }
          result.failed++
        } finally { release() }
      }
      signal.throwIfAborted()
      return { ...result, elapsedMs: Date.now() - started }
    })
  }

  async disconnectBase(baseId: string): Promise<void> {
    const connection = this.active
    if (connection?.binding?.baseId === baseId) await this.disconnect(connection.user)
  }

  async disconnect(user: SessionUser) {
    const connection = this.owned(user)
    if (connection) {
      this.close(connection)
      await connection.task?.catch(() => {})
    }
    return { disconnected: true }
  }

  private connected(user: SessionUser) {
    const connection = this.owned(user)
    if (!connection?.graph || !connection.drive) throw new OneDriveError(409, 'Connect OneDrive first.')
    return connection as Connection & Required<Pick<Connection, 'graph' | 'drive'>>
  }

  private async track<T>(connection: Connection, run: () => Promise<T>): Promise<T> {
    const task = run()
    connection.task = task
    try { return await task } finally { if (connection.task === task) connection.task = undefined }
  }
}

function hasReadScope(value: string | undefined): boolean {
  // OAuth servers may omit scope when the grant exactly matches the request.
  const granted = (value ?? scope).trim().toLowerCase().split(/\s+/)
  return granted.length === 1 && ['files.read', scope.toLowerCase()].includes(granted[0])
}

export function delegatedSourceId() { return `onedrive:${randomUUID()}` }

/** A new same-origin request can use the Strict session cookie after the redirect. */
export function oneDriveCallback() {
  const nonce = randomBytes(18).toString('base64')
  return {
    nonce,
    html: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect OneDrive</title><main><h1>Connect OneDrive</h1><p id="status" role="status">Confirming your sign-in…</p></main>
<script nonce="${nonce}">
  (async () => {
    const status = document.getElementById('status')
    const callback = location.hash.slice(1) || location.search.slice(1)
    history.replaceState(null, '', location.pathname)
    try {
      const response = await fetch('/knowledge/onedrive/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
        body: JSON.stringify({ callback }),
      })
      const result = await response.json()
      status.textContent = response.ok ? 'OneDrive is connected. Return to Knowledge to select your folder.'
        : result.error?.message || 'Return to Knowledge and start OneDrive sign-in again.'
    } catch {
      status.textContent = 'Return to Knowledge and start OneDrive sign-in again.'
    }
  })()
</script></html>`,
  }
}
