import { storageLimitBytes } from './bounds.js'
import { SEARCH_TIMEOUT_MS } from './search-timeout.js'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
/**
 * JSON HTTP surface for the knowledge service, served on the same origin as
 * the browser panel at `/knowledge/*`. Responses use a uniform envelope:
 * `{ ok: true, value }` on success, `{ ok: false, error: { code, message } }`
 * on failure.
 * @module dsh-knowledge/knowledge/http
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { lookup } from 'node:dns/promises'
import { assertSearchScope } from './search-scope.js'
import { failedItems } from './import-resume.js'
import type { ImportQuota, KnowledgeService } from './index.js'
import { ConflictError, DirectorySourceError, DocumentChangedError, ExportCancelledError, InvalidRequestError, NotFoundError } from './service-errors.js'
import { PdfViewBusyError } from './pdf-view-workers.js'
import { ProcessingPausedError } from './processing-gate.js'
import { StorageUnavailableError } from './store.js'
import { documentRevision } from './publication.js'
import { displayUrl, redactBaseConfig, visibleDrive } from './base-summary.js'
export { InvalidRequestError } from './service-errors.js'
import { estimateFileStorageBytes, estimatePathImportBytes } from './storage-estimate.js'
import { originalContentType } from './text-encoding.js'
import { mimeTypeForFileName } from './parse.js'
import { baseConfigSchema, clearsBaseSetting, configOverridesSchema } from './domain.js'
import { EvidenceRequestError } from './evidence.js'
import { DeploymentError } from './mineru-deployment-plan.js'
import { OcrInstallError } from './ocr3-release.js'
import { OcrCapacityError } from './citation-ocr.js'
import { requireLocalManagement } from './mineru-management-security.js'
import { isValidDocumentId, MAX_CITATION_PAGE_INDEX } from './citations.js'
import { isBlockedUrlHost } from './url-document.js'
import { ollamaBase } from '../ollama-endpoint.js'
import { normalizeHostname, withValidatedHost } from './net.js'
import { AuthError } from './auth/service.js'
import { OneDriveError } from './onedrive-graph.js'
import { ONE_DRIVE_CALLBACK, oneDriveCallback, oneDriveConfig } from './onedrive.js'
import { chatReaderCookie, splitChatReaderEnabled } from './auth/chat-reader.js'
import {
  canConfigure,
  publicUser,
  sessionCookie,
  tokenFromCookie,
  type AuthStatus,
  type Permission,
  type SessionUser,
} from './auth/session.js'
import type {
  AddFilesItem,
  AddFilesRequest,
  BaseConfig,
  BaseSummary,
  KnowledgeBase,
  CreateBaseRequest,
  DefaultImportRequest,
  DirectoryScanSnapshot,
  DocumentDetail,
  DocumentSummary,
  EmbeddingProvider,
  ImportUrlRequest,
  KnowledgeConfig,
  SearchRequest,
  UpdateBaseRequest,
} from './types.js'

/** Base64 bodies inflate ~33%; 128 MiB admits ~96 MiB PDFs. */
const UPLOAD_BODY_BYTES = 128 * 1024 * 1024
/** Everything else is a small JSON control body; a large one is a mistake or
 *  an attempt to exhaust the process's memory before authentication runs. */
const JSON_BODY_BYTES = 2 * 1024 * 1024
/** Credential routes are unauthenticated: a login body is a few hundred bytes. */
const AUTH_BODY_BYTES = 16 * 1024
/** Serialize one user's quota check and upload: a parallel pair could both read
 *  the same usage and jointly exceed the limit. */
const quotaLocks = new Map<string, Promise<unknown>>()
/** Exported for the regression test that a rejected upload leaves no
 *  unhandled rejection behind (DSH exits the process on those). */
export function withQuotaLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const previous = quotaLocks.get(userId) ?? Promise.resolve()
  const next = previous.then(work, work)
  // The map must hold a promise that never rejects. A rejected tracked promise
  // with no handler is an unhandled rejection, and DSH treats one as fatal.
  const settled = next.then(() => undefined, () => undefined)
  const tracked = settled.finally(() => {
    if (quotaLocks.get(userId) === tracked) quotaLocks.delete(userId)
  })
  quotaLocks.set(userId, tracked)
  return next
}

export function knowledgeRoute(service: KnowledgeService): WebRoute {
  return {
    kind: 'prefix',
    path: '/knowledge',
    handler: (req, res) => { void handleRequest(service, req, res) },
  }
}

async function handleRequest(service: KnowledgeService, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let release: (() => void | Promise<void>) | undefined
  let detach: (() => void) | undefined
  try {
    await service.whenReady()
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const pathname = url.pathname
    const rel = pathname.slice('/knowledge'.length)
    // Decode path segments so an encoded id (`%2F` in a filename, UTF-8 ids)
    // resolves to the same string the JSON API uses. A decoded segment is
    // never used as a filesystem path — only as a store key.
    const segments = rel.split('/').filter(Boolean).map(segment => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    const method = (req.method ?? 'GET').toUpperCase()

    // `authMode: none` has no credential to distinguish a trusted-local panel
    // from a hostile page. Origin==Host is not enough: a rebinding hostname
    // (attacker.example → 127.0.0.1) gives the browser a matching pair. Require
    // a loopback peer and a loopback Host on every request, reads included, so
    // a foreign name can reach the socket but not the API.
    if (authModeOf(service) === 'none') requireTrustedKnowledgeRequest(req)

    if (segments[0] === 'processors' && segments[1] === 'managed') requireLocalManagement(req, service.managementBindHost)

    // SameSite cookies also travel to a sibling port on the same site.
    // Require the panel header and same origin in every authentication mode.
    if (method !== 'GET') requireTrustedKnowledgeMutation(req)

    // Authenticate before buffering any body: otherwise an anonymous caller
    // can make the process hold the largest route's payload before the 401.
    // (The credential routes are the exception — they read their own tiny body.)
    if (method === 'GET' && pathname === ONE_DRIVE_CALLBACK && authModeOf(service) !== 'none' && oneDriveConfig()) {
      const { html, nonce } = oneDriveCallback()
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
        'x-content-type-options': 'nosniff',
      })
      res.end(html)
      return
    }
    if (segments[0] === 'auth') {
      const body = method === 'GET' ? undefined : await readJson(req, AUTH_BODY_BYTES)
      await handleAuth(service, req, res, method, segments, body ?? {})
      return
    }
    const user = authenticate(service, req)
    if (user === undefined) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
    if (user.id === 'local-demo-reader') {
      requireTrustedKnowledgeRequest(req)
      if (!demoReaderEnabled(service) || (method !== 'GET' &&
          !(method === 'POST' && segments.length === 1 && ['search', 'chat-view'].includes(segments[0]!)))) {
        throw new AuthError(403, 'forbidden', 'Demo readers can only search and view sources.')
      }
    }
    const permission = requiredPermission(method, segments)
    if (permission !== undefined && !user.permissions.includes(permission)) {
      throw new AuthError(403, 'forbidden', `Your account lacks the "${permission}" permission`)
    }
    // Refuse a private-base upload before buffering the (up to 128 MiB) body.
    // The route repeats this check, but only after readJson has already paid
    // the memory cost for a caller who cannot write to the base.
    if (method === 'POST' && segments[0] === 'bases' && segments[2] === 'files-batch' && segments[1] !== undefined) {
      if (!user.permissions.includes('settings') && !service.baseOwnedBy(user, segments[1])) {
        throw new AuthError(403, 'forbidden', 'You can only add files to your own private base')
      }
    }
    // Authorize first, then refuse expensive bodies and quota pre-scans.
    // Service entry points repeat the check after any asynchronous preflight.
    if (method === 'POST' && (segments[0] === 'import' ||
      (segments[0] === 'bases' && ['files-batch', 'documents', 'import-directory', 'import-directory-tree', 'import-path', 'source-path', 'reindex'].includes(segments[2] ?? '')))) {
      service.assertProcessingActive?.()
    }
    const proof = req.headers['x-dsh-benchmark-profile']
    if (proof !== undefined && proof !== service.benchmarkIdentity?.()?.proof) {
      throw new AuthError(403, 'forbidden', 'Benchmark profile changed')
    }
    const body = method === 'GET' ? undefined : await readJson(req, bodyLimitFor(segments))
    // The sender controls the duration of an upload. A revoked session
    // cannot retain authority by keeping a request body open.
    const current = method === 'GET' ? user : authenticate(service, req)
    if (!current || current.id !== user.id) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
    if (permission && !current.permissions.includes(permission)) throw new AuthError(403, 'forbidden', 'Permission revoked')
    const disconnect = new AbortController()
    const cancel = () => disconnect.abort()
    if (res.destroyed) return
    res.once('close', cancel)
    detach = () => { res.removeListener('close', cancel) }
    const readGuard = method === 'GET' && segments[0] === 'documents' && segments[1]
      ? service.documentReadGuard?.(segments[1]) : undefined
    const verifySession = () => {
      const active = authenticate(service, req)
      if (!active || active.id !== current.id) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
      if (permission && !active.permissions.includes(permission)) throw new AuthError(403, 'forbidden', 'Permission revoked')
    }
    const session = service.auth?.requestSignal?.(req)
    const oneDriveRead = method === 'GET' && segments[0] === 'documents' && segments[1]
      ? service.oneDriveDocumentSignal?.(segments[1]) : undefined
    const signal = AbortSignal.any([disconnect.signal, ...(session ? [session] : []), ...(oneDriveRead ? [oneDriveRead] : [])])
    const value = await route(service, method, segments, body ?? {}, url.searchParams, current, signal, session)
      .catch(error => {
        verifySession()
        if (oneDriveRead?.aborted) throw new NotFoundError('document not found')
        throw error
      })
    if (isRawDownload(value)) release = value.release
    if (res.destroyed) return
    verifySession()
    if (value !== undefined && oneDriveRead && !await service.canAccessDocument(current, segments[1], disconnect.signal)) {
      throw new NotFoundError('document not found')
    }
    signal.throwIfAborted()
    if (readGuard && !readGuard()) throw new NotFoundError('document not found')
    if (value === undefined) {
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `no route for ${method} ${pathname}` } })
      return
    }
    if (isRawDownload(value)) {
      const { fileName, mimeType, inline } = value
      const mime = mimeTypeForFileName(fileName, mimeType) ?? 'application/octet-stream'
      const contentType = 'stream' in value ? value.contentType : originalContentType(mime, value.bytes)
      res.writeHead(200, {
        'content-type': contentType,
        'content-disposition': inline === true
          ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
          : `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'content-length': String('stream' in value ? value.size : value.bytes.byteLength),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-security-policy': "sandbox; default-src 'none'",
      })
      const chunks = 'stream' in value ? value.stream : [value.bytes]
      async function* checked() {
        for await (const bytes of chunks) {
          signal.throwIfAborted()
          if (readGuard && !readGuard()) throw new NotFoundError('document not found')
          yield bytes
        }
      }
      await pipeline(Readable.from(checked()), res, { signal })
      return
    }
    writeJson(res, 200, { ok: true, value })
  } catch (error) {
    if (res.destroyed) return
    if (res.headersSent) { res.destroy(); return }
    if (error instanceof Error && error.name === 'TimeoutError') {
      writeJson(res, 504, { ok: false, error: { code: 'timeout', message: 'Knowledge request timed out' } })
      return
    }
    if (error instanceof OneDriveError) {
      writeJson(res, error.status === 401 ? 409 : error.status,
        { ok: false, error: { code: 'onedrive', message: error.message } })
      return
    }
    if (error instanceof AuthError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof PdfViewBusyError) {
      res.setHeader('Retry-After', '1')
      writeJson(res, 503, { ok: false, error: { code: 'pdf_busy', message: error.message } })
      return
    }
    if (error instanceof SourceUnavailableError || error instanceof DocumentChangedError) {
      writeSourceUnavailable(req, res, error instanceof DocumentChangedError ? error : undefined)
      return
    }
    if (error instanceof DeploymentError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof OcrInstallError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof OcrCapacityError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof EvidenceRequestError) {
      writeJson(res, error.code === 'not_found' ? 404 : 400, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // Preserve the conflict code so clients can offer the right recovery.
    if (error instanceof ConflictError) {
      writeJson(res, 409, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // A deliberate operator pause is a retryable state, not a server fault:
    // answer 409 so an upload/import client can say "resume processing first".
    if (error instanceof ProcessingPausedError || error instanceof ExportCancelledError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // A named entity that does not exist is a caller mistake, not a server
    // failure: 404 keeps it distinct from the 5xx bucket (and from the empty
    // success a filtered summary would have produced).
    if (error instanceof NotFoundError) {
      writeJson(res, 404, { ok: false, error: { code: 'not_found', message: error.message } })
      return
    }
    if (error instanceof DirectorySourceError) {
      writeJson(res, 409, {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      })
      return
    }
    if (error instanceof StorageUnavailableError) {
      // The durable backend exists but could not be opened. Answer 503 with the
      // real cause so a caller never reads this as "the library is empty".
      writeJson(res, 503, { ok: false, error: { code: 'storage_unavailable', message: error.message } })
      return
    }
    if (error instanceof InvalidRequestError) {
      writeJson(res, 400, { ok: false, error: { code: 'invalid_request', message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'error', message } })
  } finally { detach?.(); await release?.() }
}

/** Marker for a binary download response (the raw-file route). */
type RawDownload = {
  rawDownload: true
  release?(): void | Promise<void>
  fileName: string
  mimeType?: string
  /** Serve with `Content-Disposition: inline` for in-panel embedding. */
  inline?: boolean
} & ({ bytes: Uint8Array } | { stream: AsyncIterable<Uint8Array>; size: number; contentType: string })

function isRawDownload(value: unknown): value is RawDownload {
  return typeof value === 'object' && value !== null && (value as RawDownload).rawDownload === true
}

function demoReaderEnabled(service: KnowledgeService): boolean {
  return process.env.DSH_KNOWLEDGE_DEMO_READER === '1' && service.authMode === 'local'
    && ['localhost', '127.0.0.1', '::1'].includes(service.managementBindHost ?? '')
}

/** Public authentication endpoints; every other route requires a principal. */
async function handleAuth(
  service: KnowledgeService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
): Promise<void> {
  const action = segments[1]
  const chatReaders = splitChatReaderEnabled() && service.authMode !== 'none'
  const setSession = (token: string, maxAgeSeconds: number) => {
    const secure = requestIsSecure(req)
    const session = sessionCookie(token, maxAgeSeconds, { secure })
    res.setHeader('set-cookie', chatReaders ? [session, chatReaderCookie(service.auth, token, secure)] : session)
  }
  // Only the dedicated loopback demo profile offers an anonymous reader.
  // Issue an ordinary short-lived read grant. Never reuse an admin identity.
  if (method === 'POST' && segments.length === 2 && demoReaderEnabled(service) &&
      (action === 'demo-reader' || (chatReaders && action === 'chat-reader'))) {
    requireTrustedKnowledgeRequest(req)
    if (!service.auth.authenticate(req)) {
      const grant = service.auth.createSession({
        id: 'local-demo-reader', name: 'Demo reader', kind: 'local', permissions: ['read'], groups: [],
      }, 3600)
      setSession(grant.token, grant.maxAgeSeconds)
      res.writeHead(204, { 'cache-control': 'no-store' }).end()
      return
    }
    if (action === 'demo-reader') {
      res.writeHead(204, { 'cache-control': 'no-store' }).end()
      return
    }
  }
  if (chatReaders && action === 'chat-reader' && method === 'POST' && segments.length === 2) {
    service.requirePermission(req, 'read')
    res.setHeader('set-cookie', chatReaderCookie(service.auth, tokenFromCookie(req.headers.cookie), requestIsSecure(req)))
    res.writeHead(204, { 'cache-control': 'no-store' }).end()
    return
  }
  if (action === 'status' && method === 'GET' && segments.length === 2) {
    writeJson(res, 200, { ok: true, value: { ...service.authStatus(req), ...(demoReaderEnabled(service) && { demoReader: true }) } })
    return
  }
  if (action === 'login' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    if (body.username !== undefined && typeof body.username !== 'string') throw new InvalidRequestError('username must be a string')
    const result = await service.login(
      typeof body.username === 'string' ? body.username : '',
      password,
      req.socket.remoteAddress ?? '',
    )
    setSession(result.token, result.maxAgeSeconds)
    const status: AuthStatus = {
      mode: service.authMode,
      signedIn: true,
      user: publicUser(result.user),
      canConfigure: canConfigure(result.user),
      bootstrap: false,
    }
    writeJson(res, 200, { ok: true, value: status })
    return
  }
  if (action === 'logout' && method === 'POST' && segments.length === 2) {
    const token = tokenFromCookie(req.headers.cookie)
    const signedOut = await service.logout(token)
    setSession('', 0)
    writeJson(res, 200, { ok: true, value: { signedOut } })
    return
  }
  if (action === 'password' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    const bootstrap = service.authStatus(req).bootstrap
    if (bootstrap && !isLoopbackAddress(req.socket.remoteAddress)) {
      throw new AuthError(403, 'forbidden', 'first-run admin setup is only allowed from this machine')
    }
    if (bootstrap && (req.headers.forwarded !== undefined || req.headers['x-forwarded-for'] !== undefined || req.headers['x-real-ip'] !== undefined)) {
      throw new AuthError(403, 'forbidden', 'first-run admin setup refuses proxied requests')
    }
    if (!bootstrap) service.requirePermission(req, 'settings')
    const actor = service.auth.authenticate(req)
    const setupToken = bootstrap && typeof body.setupToken === 'string' ? body.setupToken : undefined
    const user = await service.setAdminPassword(password, actor, setupToken)
    if (bootstrap) {
      // First-run setup signs the operator in so they do not retype the new
      // password: verify it through the normal login path.
      const result = await service.login('', password, req.socket.remoteAddress ?? '')
      setSession(result.token, result.maxAgeSeconds)
      writeJson(res, 200, {
        ok: true,
        value: {
          mode: service.authMode,
          signedIn: true,
          user: publicUser(result.user),
          canConfigure: canConfigure(result.user),
          bootstrap: false,
        } satisfies AuthStatus,
      })
      return
    }
    setSession('', 0)
    writeJson(res, 200, { ok: true, value: service.authStatus(req) })
    void user
    return
  }
  if (action === 'policy' && method === 'GET' && segments.length === 2) {
    service.requirePermission(req, 'policy')
    writeJson(res, 200, { ok: true, value: service.auth.policySnapshot() })
    return
  }
  throw new AuthError(404, 'not_found', 'Unknown authentication route')
}

/** Resolve the caller. Test doubles that expose only the retrieval surface
 *  (citation/MIME route tests) are treated as a trusted local service. */
function authenticate(service: KnowledgeService, req: IncomingMessage): SessionUser | undefined {
  if (typeof service.auth?.authenticate !== 'function') {
    return {
      id: 'local-admin', name: 'Local admin', kind: 'local', groups: [],
      permissions: ['read', 'settings', 'sync', 'models', 'policy'],
    }
  }
  return service.auth.authenticate(req)
}

function authModeOf(service: KnowledgeService): string {
  return (service as unknown as { authMode?: string }).authMode ?? 'none'
}

/**
 * Loopback Host accepted by the trusted-local guard: `localhost`, `127.0.0.1`
 * or `::1` (`[::1]` in an HTTP Host header), with an optional port. Keep this
 * in step with `requireLocalManagement` in mineru-management-security.ts.
 */
const LOOPBACK_KNOWLEDGE_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?$/i

/**
 * Operator-configured extra Host names for a same-host reverse proxy. Entries
 * are comma-separated `host[:port]` values matched case-insensitively against
 * the whole Host header. The peer must still be loopback, so this only widens
 * the name a local proxy may present, not the network position that may call.
 */
const TRUSTED_HOSTS_ENV = 'DSH_KNOWLEDGE_TRUSTED_HOSTS'
let trustedHostsRaw: string | undefined
let trustedHostsCache = new Set<string>()

function configuredTrustedHosts(): Set<string> {
  const raw = process.env[TRUSTED_HOSTS_ENV] ?? ''
  if (raw === trustedHostsRaw) return trustedHostsCache
  trustedHostsRaw = raw
  trustedHostsCache = new Set(
    raw.split(',').map(entry => entry.trim().toLowerCase()).filter(entry => entry !== ''),
  )
  return trustedHostsCache
}

function isTrustedKnowledgeHost(host: string | undefined): boolean {
  if (host === undefined) return false
  const normalized = host.trim().toLowerCase()
  return normalized !== ''
    && (LOOPBACK_KNOWLEDGE_HOST.test(normalized) || configuredTrustedHosts().has(normalized))
}

/**
 * DNS-rebinding boundary for trusted-local (`authMode: none`) requests. With no
 * credential, network position is the whole authentication, so the peer must
 * be loopback and the Host header must name a loopback host (or one explicitly
 * listed in `DSH_KNOWLEDGE_TRUSTED_HOSTS` for a same-host reverse proxy). A
 * rebinding page reaches 127.0.0.1 but sends its own Host (and typically a
 * matching Origin), which this rejects on reads as well as mutations. A proxy
 * that preserves the external Host must either rewrite it to a loopback name
 * or list that exact `host[:port]` in the environment variable.
 */
function requireTrustedKnowledgeRequest(req: IncomingMessage): void {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests must come from this machine')
  }
  if (!isTrustedKnowledgeHost(req.headers.host)) {
    throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests require a loopback or configured trusted Host header')
  }
}

/**
 * CSRF boundary for trusted-local (`authMode: none`) mutations. The browser
 * client always sends the header; a cross-origin page cannot add it without a
 * preflight, and otherwise same-origin form/fetch requests never carry it.
 * `Sec-Fetch-Site` and `Origin` are checked as defense in depth for clients
 * that do send browser metadata. The loopback Host/peer check above runs for
 * every trusted-local request, so `Origin == Host` cannot be satisfied by a
 * rebinding hostname.
 */
function requireTrustedKnowledgeMutation(req: IncomingMessage): void {
  if (req.headers['x-dsh-knowledge-management'] !== '1') {
    throw new AuthError(403, 'forbidden', 'State-changing knowledge requests require the knowledge panel client')
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new AuthError(403, 'forbidden', 'Cross-site knowledge requests are not allowed')
  }
  const origin = req.headers.origin
  if (origin === undefined) return
  const host = req.headers.host
  if (host === undefined || (origin !== `http://${host}` && origin !== `https://${host}`)) {
    throw new AuthError(403, 'forbidden', 'Cross-origin knowledge requests are not allowed')
  }
}

function requiredTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new InvalidRequestError('title must be a nonempty string')
  return value.trim()
}

function validateBaseMetadata(service: KnowledgeService, user: SessionUser, body: Record<string, unknown>): void {
  if (body.config !== undefined) {
    if (body.config === null || typeof body.config !== 'object' || Array.isArray(body.config)) {
      throw new InvalidRequestError('config must be an object')
    }
    // Base patches pass null and blank fields through to clear an override.
    // Validate only the values that will remain after this merge.
    const values = Object.entries(body.config).filter(([key, value]) => !clearsBaseSetting(key, value))
    const checked = baseConfigSchema.safeParse(Object.fromEntries(values))
    if (!checked.success) throw new InvalidRequestError('Invalid base setting: ' + checked.error.issues[0]?.path.join('.'))
  }
  for (const field of ['name', 'description']) {
    if (body[field] !== undefined && typeof body[field] !== 'string') throw new InvalidRequestError(field + ' must be a string')
  }
  const group = body.group
  if (group === undefined) return
  if (typeof group !== 'string') throw new InvalidRequestError('group must be a string')
  if (!user.permissions.includes('settings') && group.trim() && !service.listGroups().includes(group.trim())) {
    throw new AuthError(403, 'forbidden', 'Only an administrator can create a group')
  }
}

async function assertDelegatedDocumentAccess(service: KnowledgeService, user: SessionUser, ids: readonly string[], signal: AbortSignal) {
  for (const id of ids) {
    const baseId = service.delegatedOneDriveDocumentBase?.(id)
    if (baseId && !await canAccessBase(service, user, baseId, signal)) throw new NotFoundError('document not found')
  }
}

async function canAccessDocument(service: KnowledgeService, user: SessionUser, documentId: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof service.canAccessDocument !== 'function') return true
  return service.canAccessDocument(user, documentId, signal)
}

async function canAccessBase(service: KnowledgeService, user: SessionUser, baseId: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof service.canAccessBase !== 'function') return true
  return service.canAccessBase(user, baseId, signal)
}

async function filterDocuments<T extends { id: string }>(service: KnowledgeService, user: SessionUser, documents: readonly T[], signal?: AbortSignal): Promise<T[]> {
  if (typeof service.filterDocuments !== 'function') return [...documents]
  return service.filterDocuments(user, documents, signal)
}

/** Read-only routes are open to `read`; administration routes default to
 *  `settings`, with sync/models/policy as the narrow exceptions. */
/**
 * A caller-supplied model endpoint is an SSRF surface. A loopback, link-local,
 * private, CGNAT or otherwise reserved target needs the settings permission;
 * a public hostname is additionally resolved so a name cannot point at a
 * private address. Settings operators may target local services on purpose.
 */
async function withModelEndpoint<T>(raw: unknown, user: SessionUser | undefined, run: (endpoint: string) => T): Promise<Awaited<T>> {
  const label = 'baseUrl'
  if (raw === undefined || raw === null || raw === '') return await run('')
  if (typeof raw !== 'string') throw new InvalidRequestError('baseUrl must be a string')
  if (!raw.trim()) return await run('')
  let url: URL
  try { url = new URL(raw) } catch { throw new InvalidRequestError(`${label} must be an http(s) URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new InvalidRequestError(`${label} must be an http(s) URL`)
  if (url.username || url.password || url.hash) throw new InvalidRequestError('baseUrl cannot contain userinfo or a fragment')
  const privileged = user?.permissions.includes('settings') === true
  const host = normalizeHostname(url.hostname)
  if (isBlockedUrlHost(host)) {
    if (!privileged) throw new AuthError(403, 'forbidden', `${label} requires the settings permission for local or private addresses`)
    return await run(url.toString())
  }
  if (!privileged) {
    let addresses: Array<{ address: string; family: number }>
    try {
      addresses = await lookup(host, { all: true, verbatim: true })
    } catch {
      throw new InvalidRequestError(`${label} host could not be resolved`)
    }
    if (addresses.length === 0) throw new InvalidRequestError(`${label} host could not be resolved`)
    if (addresses.some(entry => isBlockedUrlHost(entry.address))) {
      throw new AuthError(403, 'forbidden', `${label} resolves to a local or private address; the settings permission is required`)
    }
    return await withValidatedHost(url.toString(), addresses.map(entry => ({ address: entry.address, family: entry.family === 6 ? 6 as const : 4 as const })), () => run(url.toString()))
  }
  return await run(url.toString())
}

// Both usage and the ceiling can change while a filesystem scan or
// replacement estimate is waiting on I/O. Read both at the decision point.
function exceedsQuota(quota: ImportQuota | undefined, growth: number): boolean {
  return quota !== undefined && growth > 0 && quota.usedBytes + growth > quota.limit
}

function checkEstimatedGrowth(quota: ImportQuota | undefined, growth: number): void {
  if (exceedsQuota(quota, growth)) {
    throw new AuthError(413, 'storage_quota_exceeded', `This account's storage limit does not allow an estimated ${growth} more bytes`)
  }
}

/**
 * Fast pre-scan for a server-side path import. It rejects an obviously
 * oversized job before a durable record is written, but it is not the quota
 * enforcement point: the service checks ACTUAL stored bytes before every
 * document commit. The estimate mirrors `files-batch` and the `usageOverview`
 * formula: twice the raw bytes (source plus extracted text) plus a 512-byte
 * document row per new/changed file and per new directory row plus the
 * per-chunk vector and row cost; chunks are estimated from characters
 * (`3.5 * chunkSize` per chunk) because `chunkSize` is a token budget.
 * Unchanged files contribute nothing, so an unchanged re-sync is not charged
 * again. Called under {@link withQuotaLock}, so two parallel path imports
 * cannot both pass the same read.
 */
async function assertPathImportQuota(
  service: KnowledgeService,
  user: SessionUser,
  path: string,
  baseId: string,
  includesDirectories = true,
  caller?: AbortSignal,
): Promise<void> {
  if (service.storageLimitFor(user.id) === undefined) return
  const estimate = await service.estimatePathImport(path, baseId, user.id, includesDirectories ? 'tree' : 'flat', caller)
  if (estimate.files === 0 && (estimate.directories === 0 || !includesDirectories)) return
  const chunkSize = service.getConfigFor(baseId).chunkSize
  const incoming = estimatePathImportBytes(estimate.files, estimate.bytes, chunkSize, {
    // The flat `import-directory` job stores files without directory container
    // rows; only tree/path imports create the 512-byte directory documents.
    directories: includesDirectories ? estimate.directories : 0,
    fileBytes: estimate.fileBytes,
  })
  const quota = await service.beginStorageQuota(user.id)
  checkEstimatedGrowth(quota, incoming - (estimate.replacementCredit ?? 0))
}

function requiredPermission(method: string, segments: string[]): Permission | undefined {
  const first = segments[0] ?? ''
  // The receipt key also binds the initiating grants. A sync operator may
  // legitimately have no general read permission.
  if (method === 'GET' && first === 'operations' && segments.length === 2) return undefined
  const isReadOnlyGet = method === 'GET' && [
    'config', 'groups', 'stats', 'indexing-status', 'knowledge-toggle', 'default-base', 'setup-status',
    'bases', 'documents', 'import-directory', 'reindex', 'local-model-status', 'notifications', 'imports', 'embeddings', 'pipeline',
  ].includes(first)
  if (isReadOnlyGet) return 'read'
  if (first === 'onedrive') return 'read'
  if (method === 'POST' && (first === 'search' || first === 'chat-view') && segments.length === 1) return 'read'
  // Any signed-in reader may create their own private base; administration of
  // other bases still requires `settings`.
  if (method === 'POST' && first === 'bases' && segments.length === 1) return 'read'
  if (method === 'POST' && first === 'bases' && segments[2] === 'files-batch') return 'read'
  // A reader owns the private bases they create and may rename or delete them;
  // the route re-checks ownership before touching any other base.
  if ((method === 'PATCH' || method === 'DELETE') && first === 'bases' && segments.length === 2) return 'read'
  // Readers may mark their own in-app notices read.
  if (method === 'POST' && first === 'notifications' && segments.length === 3 && segments[2] === 'read') return 'read'
  // A sync operator who can start a directory import may also cancel it.
  if (method === 'POST' && first === 'import-directory' && segments.length === 3 && segments[2] === 'cancel') return 'sync'
  // Managed runtimes and cache roots grant filesystem or process authority.
  if (first === 'processors' && segments[1] === 'managed') return 'settings'
  if (first === 'local-models' && ['cache-directory', 'migrate'].includes(segments[1] ?? '')) return 'settings'
  if (['local-models', 'local-ocr', 'local-ollama', 'processors', 'model-suggestions', 'probe-embedding-dimensions'].includes(first)) {
    return 'models'
  }
  // Managed OvisOCR3 installation is machine-wide administration.
  if (first === 'ocr') return 'settings'
  if (segments[0] === 'bases' && ['import-directory', 'import-directory-tree', 'import-path'].includes(segments[2] ?? '')) {
    return 'sync'
  }
  if (segments[0] === 'bases' && segments[2] === 'sharepoint' && segments[3] === 'sync') return 'sync'
  if (segments[0] === 'bases' && segments[2] === 'sharepoint' && segments[3] === 'status' && method === 'GET') return 'read'
  if (segments[0] === 'documents' && segments[2] === 'rescan') return 'sync'
  // Scheduled sync runs with the service identity, even after logout.
  return 'settings'
}

async function route(
  service: KnowledgeService,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  query: URLSearchParams,
  user: SessionUser,
  disconnect: AbortSignal,
  session?: AbortSignal,
): Promise<unknown | undefined> {
  const [first, second, third, fourth] = segments
  if (first === 'onedrive' && segments.length === 2) {
    if (second === 'status' && method === 'GET') {
      return authModeOf(service) === 'none' ? { enabled: false, phase: 'idle' } : service.oneDrive.status(user)
    }
    if (method !== 'POST' || !session || authModeOf(service) === 'none' || !oneDriveConfig()) return undefined
    const connector = service.oneDrive
    try {
      switch (second) {
        case 'start': return await connector.start(user, session, disconnect)
        case 'complete': return await connector.complete(user, body.callback, disconnect)
        case 'preview': return await connector.preview(user, body.path, disconnect)
        case 'bind': return await connector.bind(user, disconnect)
        case 'sync': return await service.syncOneDrive(user, disconnect)
        case 'disconnect': return await connector.disconnect(user)
      }
    } catch (error) {
      if (error instanceof OneDriveError || error instanceof ProcessingPausedError) throw error
      if (error instanceof Error && error.name === 'TimeoutError') throw new OneDriveError(504, 'The OneDrive request timed out.')
      if (error instanceof Error && error.name === 'AbortError') throw new OneDriveError(409, 'The OneDrive request was cancelled.')
      throw new OneDriveError(502, 'OneDrive could not complete the operation. Check access and try again.')
    }
    return undefined
  }
  const owner = (scope: string) => JSON.stringify([scope, authModeOf(service), user.kind, user.id,
    user.directory?.userSid, [...user.permissions].sort(), [...user.groups].sort(), user.directory?.groupSids.slice().sort()])
  if (method === 'GET' && (first === 'maintenance' || first === 'operations') && segments.length === 2) {
    return service.maintenance.get(owner(first), second!) ?? { state: 'unknown' }
  }
  const execute = () => dispatchRoute(service, method, segments, body, query, user, disconnect)
  const id = body.operationId
  const rename = method === 'PATCH' && first === 'documents' && segments.length === 2
  const deletion = method === 'DELETE' && ((first === 'bases' && segments.length === 2)
    || (first === 'documents' && (segments.length === 1 || segments.length === 2)))
  if ((!rename && !deletion && method !== 'POST') || id === undefined) return execute()
  const move = (first === 'local-models' && second === 'migrate') || (first === 'bases' && third === 'source-path')
  const ingest = first === 'import' || (first === 'bases' && (third === 'files-batch' || third === 'documents' || third === 'directories' || third === 'import-path'
    || (third === 'sharepoint' && fourth === 'sync')))
  const rebuild = first === 'documents' && second === 'reindex' && segments.length === 2 ? 'bulk'
    : first === 'bases' && third === 'export' && segments.length === 3 ? 'export'
    : first === 'bases' && third === 'restore' && segments.length === 3 ? 'restore' : undefined
  if (!move && !ingest && !rebuild && !rename && !deletion) return execute()
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(id)) throw new InvalidRequestError('Invalid operation ID')
  const key = owner(move ? 'maintenance' : 'operations')
  if (service.maintenance.get(key, id)) throw new ConflictError('Operation ID already in use')
  if (rebuild) {
    // An accepted rebuild belongs to the signed-in account, independent of
    // the browser connection. Preserve revocation, shutdown and source checks.
    const lifetime = session ?? (authModeOf(service) === 'none' ? new AbortController().signal : disconnect)
    return service.maintenance.run(key, id, () => dispatchRoute(service, method, segments, body, query, user, lifetime), rebuild)
  }
  // Single-document results can include an entire extracted book. Keep
  // only the acknowledgement the panel consumes, never the source text.
  const summary = rename ? 'document' : first !== 'bases' ? undefined : third === 'import-path' ? 'path'
    : third === 'sharepoint' ? 'drive' : third === 'documents' || third === 'directories' ? 'document' : undefined
  return service.maintenance.run(key, id, execute, summary)
}

async function dispatchRoute(
  service: KnowledgeService,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  query: URLSearchParams,
  user: SessionUser,
  disconnect: AbortSignal,
): Promise<unknown | undefined> {
  if (method === 'POST' && segments.length === 1 && segments[0] === 'chat-view') {
    await service.chatPresence.observe(body, service.authMode === 'none' ? null : user.id, disconnect)
    return { accepted: true }
  }
  if (segments[0] === 'processors' && segments[1] === 'managed' && segments.length === 3) {
    const action = segments[2]
    if (action === 'status' && method === 'GET') return service.mineruDeployment.status()
    if (method === 'POST') {
      if (action !== 'cancel' && action !== 'stop') service.assertProcessingActive?.()
      if (action === 'plan') {
        if (typeof body.root !== 'string' || (body.existingModels !== undefined && typeof body.existingModels !== 'string')) throw new InvalidRequestError('root and existingModels must be directory paths')
        if (body.pythonExecutable !== undefined && typeof body.pythonExecutable !== 'string') throw new InvalidRequestError('pythonExecutable must be a Python path')
        const config = service.getConfig()
        return service.mineruDeployment.preflight({ root: body.root, existingModels: body.existingModels as string | undefined, pythonExecutable: body.pythonExecutable as string | undefined, hfEndpoint: config.hfEndpoint, pythonIndexUrl: config.mineruPythonIndexUrl })
      }
      if (action === 'python') {
        if (body.executable !== undefined && typeof body.executable !== 'string') throw new InvalidRequestError('executable must be a Python path')
        return service.mineruDeployment.pythonEnvironments(body.executable as string | undefined)
      }
      if (action === 'prepare') {
        if (typeof body.planId !== 'string' || body.confirm !== true) throw new InvalidRequestError('planId and explicit confirm:true are required')
        return service.mineruDeployment.prepare(body.planId)
      }
      if (action === 'cancel') return service.mineruDeployment.cancel()
      if (action === 'start') return service.mineruDeployment.start()
      if (action === 'stop') return service.mineruDeployment.stop()
      if (action === 'use') {
        await service.setConfig({ ...service.mineruDeployment.connection(), documentProcessorProvider: 'mineru-local', mineruTier: 'basic' })
        return { applied: true }
      }
    }
  }
  if (segments[0] === 'config' && segments.length === 1) {
    if (method === 'GET') return configFor(service, user)
    if (method === 'PUT') {
      const checked = configOverridesSchema.safeParse(body)
      if (!checked.success) throw new InvalidRequestError('Invalid setting: ' + checked.error.issues[0]?.path.join('.'))
      await service.setConfig(checked.data)
      return configFor(service, user)
    }
    return undefined
  }

  if (segments[0] === 'processors' && segments[1] === 'check' && segments.length === 2 && method === 'POST') {
    if (body.baseId !== undefined && typeof body.baseId !== 'string') throw new InvalidRequestError('baseId must be a string')
    return service.checkProcessor(body.baseId as string | undefined)
  }

  // /knowledge-toggle (invocation on/off + pinned base scope)
  if (segments[0] === 'knowledge-toggle' && segments.length === 1) {
    const visibleSettings = async () => {
      const ids = service.getEnabledBaseIds()
      if (ids === null) return { enabled: service.isEnabled(), enabledBaseIds: null, hasSelection: true }
      const enabledBaseIds = (await Promise.all(ids.map(async id =>
        await canAccessBase(service, user, id, disconnect) ? id : undefined))).filter(id => id !== undefined)
      return { enabled: service.isEnabled(), enabledBaseIds, hasSelection: ids.length > 0 }
    }
    if (method === 'GET') return visibleSettings()
    if (method === 'PUT') {
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
      const enabledBaseIds = body.enabledBaseIds === null ? null : optionalStringList(body.enabledBaseIds, 'enabledBaseIds')
      if (body.selected !== undefined || body.baseId !== undefined) {
        const { baseId, selected } = body
        if (typeof baseId !== 'string' || !baseId || typeof selected !== 'boolean' || enabledBaseIds !== undefined || body.enabled !== undefined) {
          throw new InvalidRequestError('Provide baseId and selected together without replacement settings')
        }
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        await service.setInvocationSettings({ selection: { baseId, selected } })
      } else await service.setInvocationSettings({ enabled: body.enabled, enabledBaseIds })
      return visibleSettings()
    }
    return undefined
  }

  // /groups
  if (segments[0] === 'groups' && segments.length === 1) {
    if (method === 'GET') {
      if (user.permissions.includes('settings')) return service.listGroups()
      const visible = new Set((await service.listBasesFor(user, disconnect)).map(base => base.group))
      return service.listGroups().filter(group => visible.has(group))
    }
    if (method === 'POST') return service.createGroup(typeof body.name === 'string' ? body.name : '')
    if (method === 'PATCH') {
      return service.renameGroup(
        typeof body.from === 'string' ? body.from : '',
        typeof body.to === 'string' ? body.to : '',
      )
    }
    if (method === 'DELETE') {
      return service.deleteGroup(typeof body.name === 'string' ? body.name : '').then(() => ({ deleted: true }))
    }
    return undefined
  }

  // /stats
  if (segments[0] === 'stats' && segments.length === 1 && method === 'GET') {
    // Global aggregates reveal the size of content the caller cannot read.
    if (authModeOf(service) === 'ad' && !user.permissions.includes('settings')) {
      throw new AuthError(403, 'forbidden', 'Library-wide statistics require the settings permission')
    }
    return service.stats()
  }

  if (segments[0] === 'setup-status' && segments.length === 1 && method === 'GET') {
    const status = await service.setupStatus()
    const canStart = user.permissions.includes('settings')
    if (user.permissions.includes('models') || canStart) return { ...status, canStart }
    return { ready: status.ready, canStart, steps: status.steps.map(({ id, label, state, progress, optional }) =>
      ({ id, label, state, progress, optional, detail: '', ...(state === 'error' ? { reason: 'setup_failed' } : {}) })) }
  }
  // Explicitly start missing first-run downloads; admin-only via the default map.
  if (segments[0] === 'setup-ensure' && segments.length === 1 && method === 'POST') return service.ensureSetup()
  if (segments[0] === 'processing') {
    if (segments.length === 1 && method === 'GET') {
      const status = service.processingStatus()
      if (user.permissions.includes('settings')) {
        const integrity = service.integrityStatus?.()
        return integrity ? { ...status, integrity } : status
      }
      if (!status.embedding?.lanes) return status
      return { ...status, embedding: { ...status.embedding, lanes: status.embedding.lanes.map(({ reason: _detail, ...lane }) => lane) } }
    }
    if (segments.length === 2 && segments[1] === 'pause' && method === 'POST') return service.pauseAllProcessing()
    if (segments.length === 2 && segments[1] === 'resume' && method === 'POST') return service.resumeAllProcessing()
    return undefined
  }
  if (segments[0] === 'embeddings' && segments[1] === 'status' && segments.length === 2 && method === 'GET') {
    const status = service.embeddingStatus()
    // Worker stderr, paths and probe diagnostics can contain local paths.
    if (user.permissions.includes('settings')) {
      if (query.get('benchmark') === '1') return { ...status, benchmark: service.benchmarkIdentity?.() }
      return status
    }
    return { ...status, modelDir: undefined, lanes: status.lanes?.map(
      ({ modelDir: _path, runtime: _runtime, lastError: _error, blockedReason: _reason, ...publicLane }) => publicLane,
    ) }
  }
  // Park/resume the discrete-GPU embedding lane while interactive OCR/models
  // use it. POST defaults to the `settings` permission.
  if (segments[0] === 'embeddings' && segments[1] === 'main-gpu' && segments.length === 2 && method === 'POST') {
    if (typeof body.allowed !== 'boolean') throw new InvalidRequestError('allowed must be a boolean')
    return service.setEmbeddingMainGpuAllowed(body.allowed)
  }
  // Preempt or resume all bulk lanes (CPU + discrete GPU) around interactive
  // work that needs those resources immediately.
  if (segments[0] === 'embeddings' && segments[1] === 'interactive' && segments.length === 2 && method === 'POST') {
    if (typeof body.active !== 'boolean') throw new InvalidRequestError('active must be a boolean')
    return body.active ? service.beginInteractiveEmbedding() : service.endInteractiveEmbedding()
  }
  // Usage overview, research history and time series share an admin check.
  // Keep it explicit because the data spans every user and base.
  if (segments[0] === 'usage' && method === 'GET') {
    if (!user.permissions.includes('settings')) throw new AuthError(403, 'forbidden', 'Usage data requires the settings permission')
    if (segments.length === 1) return service.usageOverview()
    if (segments.length === 2 && segments[1] === 'research') {
      const userId = query.get('userId')
      const before = query.get('before') ?? undefined
      if (!userId || userId.length > 512 || (before !== undefined && !/^[a-f0-9]{64}$/.test(before))) {
        throw new InvalidRequestError('Provide a user ID and a valid research cursor.')
      }
      return service.researchJournal?.researchRuns(userId, before) ?? { items: [] }
    }
    if (segments.length === 2 && segments[1] === 'timeseries') {
      const rawDays = query.get('days')
      const days = rawDays === null ? 30 : Number(rawDays)
      if (!Number.isInteger(days) || days < 1 || days > 366) {
        throw new InvalidRequestError('days must be an integer between 1 and 366')
      }
      return service.usageTimeseries(days)
    }
    return undefined
  }

  // /admin/auth-events — recent sign-in attempts, administrators only.
  if (segments[0] === 'admin' && segments[1] === 'auth-events' && segments.length === 2 && method === 'GET') {
    const limit = readIntQuery(query, 'limit') ?? 100
    return service.authEvents(limit)
  }

  // /admin/users — account controls (enable/disable, storage ceiling).
  if (segments[0] === 'admin' && segments[1] === 'users') {
    if (!user.permissions.includes('settings')) {
      throw new AuthError(403, 'forbidden', 'User administration requires the settings permission')
    }
    if (segments.length === 2 && method === 'GET') return service.adminUsers()
    if (segments.length === 3 && method === 'PATCH') {
      const target = String(segments[2] ?? '').trim()
      if (target === '') throw new InvalidRequestError('a user id is required')
      if (typeof body !== 'object' || body === null) throw new InvalidRequestError('a JSON object is required')
      const raw = body as { disabled?: unknown; storageLimitBytes?: unknown }
      const controls: { disabled?: boolean; storageLimitBytes?: number | null } = {}
      if (raw.disabled !== undefined) {
        if (typeof raw.disabled !== 'boolean') throw new InvalidRequestError('disabled must be a boolean')
        controls.disabled = raw.disabled
      }
      if (raw.storageLimitBytes !== undefined) controls.storageLimitBytes = storageLimitBytes(raw.storageLimitBytes)
      if (controls.disabled === undefined && controls.storageLimitBytes === undefined) {
        throw new InvalidRequestError('pass disabled and/or storageLimitBytes')
      }
      return service.setUserControls(target, controls, user)
    }
    return undefined
  }

  // /pipeline — richer per-base progress for the review page.
  if (segments[0] === 'pipeline' && segments.length === 1 && method === 'GET') {
    const baseId = query.get('baseId')
    if (baseId === null || baseId === '') throw new InvalidRequestError('pipeline requires a baseId query parameter')
    // Progress carries document titles, file names and counts: a base the
    // caller cannot read must answer exactly like a missing one.
    if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
    return service.pipelineSnapshot(baseId, user, disconnect)
  }

  // /imports — progress of background imports/reindexes (queue position + ETA input).
  if (segments[0] === 'imports' && segments.length === 1 && method === 'GET') {
    const jobs = service.importJobs(user)
    if (authModeOf(service) === 'none' || user.permissions.includes('settings')) return jobs
    const visible = new Set<string>()
    for (const baseId of new Set(jobs.map(job => job.baseId))) {
      if (await canAccessBase(service, user, baseId, disconnect)) visible.add(baseId)
    }
    return jobs
      .filter(job => visible.has(job.baseId))
      .map(job => ({ jobId: job.jobId, ...redactedJobOutcome(job), errors: 0, queuePosition: null }))
  }

  // /notifications — in-app notices for the signed-in user's own long jobs.
  if (segments[0] === 'notifications') {
    if (segments.length === 1 && method === 'GET') return service.notifications(user?.id ?? 'public')
    if (segments.length === 3 && segments[2] === 'read' && method === 'POST') {
      service.markNotificationRead(segments[1]!, user?.id ?? 'public')
      return { read: true }
    }
    return undefined
  }

  // /local-model-status?model=...
  if (segments[0] === 'local-model-status' && segments.length === 1 && method === 'GET') {
    const model = query.get('model') ?? undefined
    if (model !== undefined && (model.length > 200 || model.includes('..') || !/^[A-Za-z0-9._:/-]+$/.test(model))) {
      throw new InvalidRequestError('invalid model id')
    }
    const baseId = query.get('baseId') ?? undefined
    if (baseId !== undefined && !(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
    const status = await service.getLocalModelStatus(model, baseId)
    if (user.permissions.includes('models') || user.permissions.includes('settings')) return status
    return { model: status.model, status: status.status, progress: status.progress, runtimeState: status.runtimeState,
      message: '', ...(status.status === 'error' ? { reason: 'model_unavailable' } : {}) }
  }

  // /probe-embedding-dimensions — embed one probe text and return the vector
  // width (Cherry's dimension probe, run before a config save).
  if (segments[0] === 'probe-embedding-dimensions' && segments.length === 1 && method === 'POST') {
    const baseId = body.baseId
    if (baseId !== undefined) {
      if (typeof baseId !== 'string' || !baseId) throw new InvalidRequestError('baseId must be a nonempty string')
      if (!user.permissions.includes('settings')) throw new AuthError(403, 'forbidden', 'Base probes require settings permission')
      if (!await canAccessBase(service, user, baseId, disconnect)) throw new NotFoundError('knowledge base not found')
    }
    return withModelEndpoint(body.baseUrl, user, baseUrl => service.probeEmbeddingDimensions({
      ...(typeof baseId === 'string' ? { baseId } : {}),
      ...(typeof body.provider === 'string' ? { provider: body.provider as EmbeddingProvider } : {}),
      ...(typeof body.baseUrl === 'string' ? { baseUrl } : {}),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      ...(baseId && body.inheritApiKey === true ? { inheritApiKey: true } : {}),
      redirect: 'manual',
    }))
  }

  // /local-models (list) and /local-models/download|remove|cancel?model=...
  if (segments[0] === 'local-models') {
    if (segments.length === 1 && method === 'GET') return service.listLocalModels()
    if (segments.length !== 2) return undefined
    if (segments[1] === 'cache-directory' && method === 'POST') {
      if (body.path !== undefined && typeof body.path !== 'string') throw new InvalidRequestError('path must be a directory path string')
      return service.prepareLocalModelCacheDirectory(body.path as string | undefined)
    }
    if (segments[1] === 'custom' && method === 'POST') {
      return service.registerCustomLocalReranker(typeof body.id === 'string' ? body.id : '')
    }
    if (segments[1] === 'self-test' && method === 'POST') {
      return service.selfTestLocalModel(typeof body.id === 'string' ? body.id : '')
    }
    if (segments[1] === 'download' && method === 'POST') {
      return service.downloadLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'cancel' && method === 'POST') {
      return service.cancelLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'remove' && method === 'DELETE') {
      return service.deleteLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'migrate' && method === 'POST') {
      if (typeof body.to !== 'string') throw new InvalidRequestError('to must be a directory path string')
      const to = body.to
      return service.migrateLocalModels(to)
    }
    return undefined
  }

  // /ocr/install-status, /ocr/install, /ocr/install/cancel, /ocr/remove —
  // managed OvisOCR3 installation (the legacy `local-ocr` routes remain for
  // older clients but no longer download anything).
  if (segments[0] === 'ocr') {
    if (segments.length === 2 && segments[1] === 'install-status' && method === 'GET') return service.getOcrInstallStatus()
    if (segments.length === 2 && segments[1] === 'install' && method === 'POST') return service.startOcrInstall()
    if (segments.length === 3 && segments[1] === 'install' && segments[2] === 'cancel' && method === 'POST') return service.cancelOcrInstall()
    if (segments.length === 2 && segments[1] === 'remove' && method === 'DELETE') {
      const { root, revision } = body
      if (typeof root !== 'string' || !root || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
        throw new InvalidRequestError('Provide the root and revision from the reviewed OCR installation status')
      }
      return service.removeOcrInstall({ root, revision })
    }
    return undefined
  }

  // /local-ocr (status/download/remove) — scanned-PDF OCR models
  if (segments[0] === 'local-ocr') {
    if (method === 'GET' && segments.length === 1) return service.getOcrStatus()
    if (segments.length !== 2) return undefined
    if (segments[1] === 'download' && method === 'POST') return service.downloadOcr()
    if (segments[1] === 'remove' && method === 'DELETE') return service.deleteOcr()
    return undefined
  }

  // /local-ollama (pull/tags/status) — Ollama model management
  if (segments[0] === 'local-ollama' && segments.length === 2) {
    if (segments[1] === 'tags' && method === 'GET') {
      const tagsUrl = query.get('baseUrl')
      return { models: await withModelEndpoint(tagsUrl, user, url => service.listOllamaModels(url)) }
    }
    if (segments[1] === 'pull' && method === 'POST') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new InvalidRequestError('Ollama model name is empty')
      // Fire-and-forget with status polling (same posture as local models).
      return withModelEndpoint(body.baseUrl, user, url => {
        try { ollamaBase(url) } catch { throw new InvalidRequestError('Invalid Ollama endpoint') }
        const { jobId, endpoint, task } = service.startOllamaPull(model, url)
        void task.catch(() => {})
        return { started: true, jobId, endpoint }
      })
    }
    if (segments[1] === 'pull' && method === 'DELETE') {
      const model = query.get('model') ?? ''
      if (model === '') throw new InvalidRequestError('Ollama model name is empty')
      service.cancelOllamaPull(model, query.get('jobId') ?? undefined)
      return { cancelled: true }
    }
    if (segments[1] === 'delete' && method === 'DELETE') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new InvalidRequestError('Ollama model name is empty')
      await withModelEndpoint(body.baseUrl, user, url => service.deleteOllamaModel(model, url))
      return { deleted: true }
    }
    if (segments[1] === 'status' && method === 'GET') {
      return service.getOllamaPullStatus(query.get('model') ?? '', query.get('jobId') ?? undefined)
    }
    if (segments[1] === 'pulls' && method === 'GET') {
      return { pulls: service.activeOllamaPulls() }
    }
    return undefined
  }

  // /model-suggestions
  if (segments[0] === 'model-suggestions' && segments.length === 1 && method === 'GET') {
    return service.modelSuggestions()
  }

  // /indexing-status
  if (segments[0] === 'indexing-status' && segments.length === 1 && method === 'GET') {
    const items = service.indexingStatus()
    const visible = await filterDocuments(service, user, items.map(item => ({ id: item.docId })), disconnect)
    const allowed = new Set(visible.map(item => item.id))
    return items.filter(item => allowed.has(item.docId)).map(item =>
      item.status === 'failed' && !user.permissions.includes('settings') ? { ...item, error: { code: item.error.code, message: '' } } : item)
  }

  // Both job types use the same visibility and redaction rules. A missing
  // record is distinct from an unknown route. Cancellation stays idempotent.
  if ((segments[0] === 'import-directory' || segments[0] === 'reindex') && segments.length >= 2) {
    const jobId = segments[1]
    const directory = segments[0] === 'import-directory'
    const missing = directory ? 'import job not found' : 'reindex job not found'
    if (method === 'GET' && segments.length === 2) {
      const job = directory ? service.directoryImportStatus(jobId) : service.reindexJobStatus(jobId)
      if (!job || !(await canAccessBase(service, user, job.baseId, disconnect))) throw new NotFoundError(missing)
      if (user.permissions.includes('settings')) return job
      return { ...redactedJobOutcome({ ...job, errors: failedItems(job) }), errors: [] }
    }
    if (segments.length === 3 && segments[2] === 'cancel' && method === 'POST') {
      const job = await service.jobForCancellation(jobId, directory ? 'directory' : 'reindex')
      if (job) {
        if (!(await canAccessBase(service, user, job.baseId, disconnect))) throw new NotFoundError(missing)
        if (directory) await service.cancelDirectoryImport(jobId, job.baseId)
        else await service.cancelReindexJob(jobId, job.baseId)
      }
      return { cancelled: true }
    }
    return undefined
  }

  // /default-base — read/change the base that receives base-less imports,
  // /default-base/ensure — resolve it, creating one from the name hint.
  if (segments[0] === 'default-base') {
    if (segments.length === 1) {
      if (method === 'GET') {
        const baseId = service.getDefaultBaseId()
        // A reader must not learn about a default base their account cannot read.
        if (baseId !== undefined && !(await canAccessBase(service, user, baseId, disconnect))) {
          return { baseId: null, base: null }
        }
        if (baseId === undefined) return { baseId: null, base: null }
        const summary = (await service.listBasesFor(user, disconnect)).find(candidate => candidate.id === baseId) ?? null
        return { baseId: summary?.id ?? null, base: summary === null ? null : redactBaseSummary(summary, user) }
      }
      if (method === 'PUT') {
        if (body.baseId !== null && typeof body.baseId !== 'string') {
          throw new InvalidRequestError('baseId must be a string or null')
        }
        if (typeof body.baseId === 'string' && !await canAccessBase(service, user, body.baseId, disconnect)) {
          throw new NotFoundError('knowledge base not found')
        }
        const base = await service.setDefaultBase(body.baseId === null ? undefined : body.baseId)
        if (base === undefined) return { baseId: null, base: null }
        const summary = (await service.listBasesFor(user, disconnect)).find(candidate => candidate.id === base.id) ?? null
        return { baseId: summary?.id ?? null, base: summary === null ? null : redactBaseSummary(summary, user) }
      }
      return undefined
    }
    if (segments.length === 2 && segments[1] === 'ensure' && method === 'POST') {
      if (body.nameHint !== undefined && typeof body.nameHint !== 'string') {
        throw new InvalidRequestError('nameHint must be a string')
      }
      const resolved = await service.ensureDefaultBase(body.nameHint as string | undefined)
      if (!await canAccessBase(service, user, resolved.base.id, disconnect)) throw new NotFoundError('knowledge base not found')
      const summary = (await service.listBasesFor(user, disconnect)).find(candidate => candidate.id === resolved.base.id)
      if (!summary) throw new NotFoundError('knowledge base not found')
      return {
        baseId: summary.id,
        baseName: summary.name,
        baseCreated: resolved.created,
        base: redactBaseSummary(summary, user),
      }
    }
    return undefined
  }

  // /import — a base-less batch import. The default base is created on the
  // first drop and reused afterwards; an explicit baseId still wins.
  if (segments[0] === 'import' && segments.length === 1 && method === 'POST') {
    const bodyRequest = body as Partial<DefaultImportRequest>
    if (!Array.isArray(bodyRequest.files)) {
      throw new InvalidRequestError('import requires a "files" array')
    }
    const conflict = readUploadConflict(bodyRequest.conflict)
    return service.addFilesToDefault({
      files: readUploadItems(bodyRequest.files, conflict, 'import'),
      baseId: destinationId(body, 'baseId'),
      conflict,
      parentDirectoryId: destinationId(body, 'parentDirectoryId'),
    }, undefined, user)
  }

  // /bases
  if (segments[0] === 'bases') {
    if (segments.length === 1) {
      if (method === 'GET') {
        const bases = typeof service.listBasesFor === 'function' ? await service.listBasesFor(user, disconnect) : service.listBases()
        // `sourceInfo` may carry an absolute server path; readers get only the
        // display basename (redactBaseSummary also drops sourcePath).
        return bases.map(base => redactBaseSummary(base, user))
      }
      if (method === 'POST') {
        // Validate the two fields the service dereferences immediately: without
        // this, `{}` produced an internal `Cannot read properties of undefined`
        // TypeError reported as a 500 server fault.
        if (typeof body.name !== 'string' || body.name.trim() === '') {
          throw new InvalidRequestError('createBase requires a non-empty "name"')
        }
        if (!user.permissions.includes('settings') && body.sharepoint !== undefined) {
          // Resolving a Graph target uses the tenant's app credentials; a
          // reader must not be able to probe SharePoint sites/OneDrive users
          // with them. The panel only offers this source to administrators.
          throw new AuthError(403, 'forbidden', 'Only administrators can create SharePoint/OneDrive-backed bases')
        }
        if (body.sharepoint !== undefined) {
          if (typeof body.sharepoint !== 'object' || body.sharepoint === null || Array.isArray(body.sharepoint)) {
            throw new InvalidRequestError('sharepoint must be an object with a "target"')
          }
          const target = (body.sharepoint as { target?: unknown }).target
          if (typeof target !== 'string' || target.trim() === '') {
            throw new InvalidRequestError('sharepoint.target must be a SharePoint site URL, OneDrive account, or drive id')
          }
          if (!service.sharePointConfigured()) {
            throw new InvalidRequestError('SharePoint/OneDrive is not configured: set the tenant id, client id and client secret in the knowledge settings')
          }
        }
        const raw = body as unknown as CreateBaseRequest
        // A reader-created private base must run with the deployment's
        // embedding/rerank/processing configuration. Honouring a caller-supplied
        // config here would let any reader point `embeddingBaseUrl` (or
        // `rerankBaseUrl`, `mineruApiHost`, `ovModelDir`) at an internal
        // service or local path and drive it from a search/upload. Only the
        // ownership fields are set for non-administrators.
        const request: CreateBaseRequest = user.permissions.includes('settings')
          ? raw
          : { ...raw, config: { shared: false, ownerId: user.id } }
        validateBaseMetadata(service, user, body)
        if (body.forUpload === true) service.assertProcessingActive()
        return baseResponse(await service.createBaseFor(user, request), user)
      }
      return undefined
    }
    const baseId = segments[1]
    if (segments.length === 2) {
      if ((method === 'PATCH' || method === 'DELETE') && service.isDelegatedOneDriveBase?.(baseId)
        && !await canAccessBase(service, user, baseId, disconnect)) throw new NotFoundError('knowledge base not found')
      // `settings` is an explicit maintenance capability: an administrator may
      // reconfigure, rename, publish or delete any base, including another
      // user's private base (see docs/USAGE.md "Private and shared bases").
      // Content reads still enforce ownership/ACL separately, so maintenance
      // does not become a read path. A reader may manage only the private base
      // they own; anything else answers 404 rather than confirming existence.
      if ((method === 'PATCH' || method === 'DELETE')
        && user?.permissions.includes('settings') !== true
        && (user === undefined || !service.baseOwnedBy(user, baseId))) {
        throw new NotFoundError('knowledge base not found')
      }
      if (method === 'PATCH') {
        // A non-admin owner may rename the base, not rewrite its endpoints or
        // ACL mode: configuration can point the service at internal addresses.
        if (user?.permissions.includes('settings') !== true && (body as { config?: unknown }).config !== undefined) {
          throw new AuthError(403, 'forbidden', 'Only an administrator can change base configuration')
        }
        // Ownership is assigned at creation and is not transferable through a
        // config patch: otherwise a settings admin could rewrite `ownerId` and
        // read another user's private base.
        const config = body.config
        if (typeof config === 'object' && config !== null && (config as { ownerId?: unknown }).ownerId !== undefined) {
          throw new InvalidRequestError('base ownership cannot be changed through an update')
        }
        validateBaseMetadata(service, user, body)
        const updated = await service.renameBase(baseId, body as unknown as UpdateBaseRequest)
        return baseResponse(updated, user)
      }
      if (method === 'DELETE') return service.deleteBase(baseId).then(() => ({ deleted: true }))
      return undefined
    }
    if (segments.length === 4 && segments[2] === 'export' && method === 'POST') {
      if (!user.permissions.includes('read') || !await canAccessBase(service, user, baseId, disconnect)) {
        throw new NotFoundError('knowledge base not found')
      }
      if (segments[3] === 'cancel') return service.cancelBaseExport(baseId, body.exportId)
      if (segments[3] === 'estimate') return service.estimateBaseExport(baseId, user, disconnect)
      return undefined
    }
    if (segments.length === 4 && segments[2] === 'sharepoint') {
      if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
      if (segments[3] === 'status' && method === 'GET') {
        const status = service.sharePointStatus(baseId)
        if (user.permissions.includes('settings')) return status
        // Counts and source coordinates describe the whole drive; a reader gets
        // only what their own document filter can see.
        const visible = await filterDocuments(service, user, service.listDocuments(baseId), disconnect)
        return { configured: status.configured, documentCount: visible.filter(doc => doc.sourceType !== 'directory').length }
      }
      if (segments[3] === 'sync' && method === 'POST') {
        // Starting a delta pass spends the tenant app credentials and can read
        // the whole drive. Base visibility alone is not enough: require an
        // administrator or the owner of a private base. Status GET stays
        // readable so a reader can still see the shared drive's summary.
        if (!user.permissions.includes('settings') && !service.baseOwnedBy(user, baseId)) {
          throw new AuthError(403, 'forbidden', 'Only an administrator or the base owner can sync a SharePoint/OneDrive base')
        }
        const result = await service.syncSharePointBase(baseId)
        if (user.permissions.includes('settings')) return result
        // A drive-wide report contains paths, IDs and totals outside the owner's grants.
        return { completed: true }
      }
      return undefined
    }
    if (segments.length === 3) {
      if (segments[2] === 'stats' && method === 'GET') {
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        return service.statsForUser(baseId, user, disconnect)
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || (body.damagedOnly !== undefined && typeof body.damagedOnly !== 'boolean')) {
          throw new InvalidRequestError('Reindex expects an object with an optional boolean damagedOnly')
        }
        const damagedOnly = body.damagedOnly === true
        return service.withSourceAccess(user, () => service.startReindexBase(baseId, { damagedOnly, requestedBy: user.id }))
      }
      if (segments[2] === 'files-batch' && method === 'POST') {
        if (!user.permissions.includes('settings') && !service.baseOwnedBy(user, baseId)) {
          throw new AuthError(403, 'forbidden', 'You can only add files to your own private base')
        }
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        const bodyRequest = body as Partial<AddFilesRequest>
        // A malformed body is a client mistake, not a missing endpoint: returning
        // `undefined` here fell through to the "no route" 404, which sends the
        // caller looking for the wrong problem.
        if (!Array.isArray(bodyRequest.files)) {
          throw new InvalidRequestError('files-batch requires a "files" array')
        }
        // Capture after the check: closures below lose the narrowing.
        const rawFiles = bodyRequest.files
        const conflict = readUploadConflict(bodyRequest.conflict)
        const files = readUploadItems(rawFiles, conflict, 'files-batch')
        const request: AddFilesRequest = {
          baseId, files, conflict,
          parentDirectoryId: destinationId(body, 'parentDirectoryId'),
        }
        const add = (quota?: ImportQuota) => service.addFiles(request, quota, user)
        if (conflict === 'detect') {
          const detection = await service.addFiles({ ...request, files: files.map(({ fileName }) => ({ fileName })) }, undefined, user)
          if (detection.status === 'conflicts' || files.some(file => file.contentBase64 === undefined)) return detection
        }
        if (!user.permissions.includes('settings') && service.baseOwnedBy(user, baseId)) {
          if (service.storageLimitFor(user.id) !== undefined) {
            return withQuotaLock(user.id, async () => {
              // Estimate the whole batch before adding anything. Adding one file
              // at a time and synthesizing an `added` result hid `detect`'s
              // clean/conflicts outcome and let a conflict bypass the quota read.
              const quota = await service.beginStorageQuota(user.id)
              const chunkSize = service.getConfigFor(baseId).chunkSize
              const incoming = files.reduce((sum, file) => {
                const encoded = file.contentBase64?.length ?? 0
                // A file costs the raw upload plus extracted text, its chunks
                // and 1024-float vectors, plus the 512-byte document row. The
                // chunk count is estimated from the token budget converted to
                // characters; treating `chunkSize` as bytes overcharged ~2x.
                return sum + estimateFileStorageBytes(Math.ceil(encoded * 0.75), chunkSize)
              }, 0)
              if (exceedsQuota(quota, incoming)) {
                checkEstimatedGrowth(quota, await service.estimateUploadGrowth(request, user))
              }
              // The pre-check is only a fast reject. Queue each document with a
              // running actual-bytes reservation; the background commit rejects
              // a compressed source whose extracted text overruns the ceiling.
              return add(quota)
            })
          }
          return add(await service.beginStorageQuota(user.id))
        }
        return add()
      }
      if (segments[2] === 'export' && method === 'POST') {
        if (!user.permissions.includes('read') || !await canAccessBase(service, user, baseId, disconnect)) {
          throw new NotFoundError('knowledge base not found')
        }
        if (typeof body.directory !== 'string') throw new InvalidRequestError('Select an export directory')
        if (body.exportId !== undefined && typeof body.exportId !== 'string') throw new InvalidRequestError('Invalid export ID')
        return service.exportBase(baseId, body.directory, user, disconnect, body.exportId)
      }
      if (segments[2] === 'restore' && method === 'POST') {
        // Restore re-embeds every document and copies its raw bytes into a new
        // base, so it reads the source: a base the caller cannot read must not
        // be restorable (private bases are owner-only).
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        validateBaseMetadata(service, user, body)
        const name = typeof body.name === 'string' ? body.name : ''
        return baseResponse(await service.restoreBase(baseId, name, body.config as BaseConfig | undefined, user, disconnect), user)
      }
      if (['import-directory', 'import-directory-tree', 'import-path'].includes(segments[2] ?? '') && method === 'POST') {
        // `sync` is deployment-wide; the base still has to be visible to this
        // account, so a sync operator cannot write into another user's private
        // base by guessing its id.
        if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
        const path = await service.authorizedImportPath(user, baseId, typeof body.path === 'string' ? body.path : '', disconnect)
        const start = (): unknown => {
          // Persist the importer on every created document. usageOverview
          // charges their storage to this user, so repeated sync imports into
          // an unowned base accumulate against the caller's quota instead of
          // disappearing into the owner/public row.
          if (segments[2] === 'import-directory') return service.importDirectory({ baseId, path, importedBy: user.id })
          if (segments[2] === 'import-directory-tree') return service.importDirectoryTree(baseId, path, undefined, user.id)
          return service.importFromPath(baseId, path, user.id)
        }
        // Path imports read server files directly, so the upload-payload quota
        // never sees their bytes. A non-settings sync operator must pre-scan the
        // source and stay within their ceiling before a job is registered.
        // Settings skips this estimate. Attributed rows still use the actual storage ledger.
        if (user.permissions.includes('settings')) return service.withSourceAccess(user, start)
        return service.withSourceAccess(user, () => withQuotaLock(user.id, async () => {
          await assertPathImportQuota(service, user, path, baseId, segments[2] !== 'import-directory', disconnect)
          disconnect?.throwIfAborted()
          return start()
        }))
      }
      if (segments[2] === 'source-path' && method === 'POST') {
        return service.withSourceAccess(user, () => service.setBaseSourcePath(
          baseId,
          typeof body.sourceId === 'string' ? body.sourceId : '',
          typeof body.path === 'string' ? body.path : '',
        ))
      }
      if (segments[2] === 'directories' && method === 'POST') {
        return service.createDirectory(
          baseId,
          requiredTitle(body.title),
          destinationId(body, 'parentDirectoryId'),
        )
      }
      if (segments[2] === 'documents') {
        if (method === 'GET') {
          if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
          const documents = await filterDocuments(service, user, service.listDocuments(baseId), disconnect)
          // Absolute source paths are server layout, not reader information.
          if (user.permissions.includes('settings')) return documents
          const counts = new Map<string, number>()
          for (const doc of documents) {
            if (doc.parentDirectoryId) counts.set(doc.parentDirectoryId, (counts.get(doc.parentDirectoryId) ?? 0) + 1)
          }
          return documents.map(doc => redactDocumentForReader(doc.sourceType === 'directory'
            ? { ...doc, childCount: counts.get(doc.id) ?? 0 } : doc, user))
        }
        if (method === 'POST') {
          if (!(await canAccessBase(service, user, baseId, disconnect))) throw new NotFoundError('knowledge base not found')
          const inputs = [body.url, body.content, body.contentBase64].filter(value => value !== undefined)
          if (inputs.length !== 1 || typeof inputs[0] !== 'string' || !inputs[0].trim()) {
            throw new InvalidRequestError('Provide exactly one nonempty url, content or contentBase64 string')
          }
          if (typeof body.url === 'string') {
            return service.addUrlDocument({
              baseId,
              url: body.url,
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              parentDirectoryId: destinationId(body, 'parentDirectoryId'),
            } satisfies ImportUrlRequest)
          }
          // Uploads are quota-checked only for a non-settings caller who owns
          // the base: their storage row owns the document. A settings caller is
          // the administrator, and another owner's base charges that owner.
          const quotaApplies = !user.permissions.includes('settings') && service.baseOwnedBy(user, baseId)
          if (typeof body.contentBase64 === 'string') {
            if (typeof body.fileName !== 'string' || !body.fileName.trim()) throw new InvalidRequestError('fileName is required for an upload')
            const conflict = readUploadConflict(body.conflict)
            return service.addFileDocument({
              baseId,
              fileName: body.fileName,
              ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              conflict,
              parentDirectoryId: destinationId(body, 'parentDirectoryId'),
              contentBase64: body.contentBase64,
            }, quotaApplies ? await service.beginStorageQuota(user.id) : undefined, user)
          }
          const textRequest = {
            baseId,
            title: typeof body.title === 'string' ? body.title : 'untitled',
            content: typeof body.content === 'string' ? body.content : '',
            parentDirectoryId: destinationId(body, 'parentDirectoryId'),
          }
          // Text ingest is synchronous, so the actual-bytes check can answer
          // 413 to this request. Re-seed inside the lock so a concurrent add by
          // the same user is reflected in the running total.
          if (quotaApplies) {
            return withQuotaLock(user.id, async () => service.addTextDocument(textRequest, await service.beginStorageQuota(user.id)))
          }
          return service.addTextDocument(textRequest)
        }
      }
    }
    return undefined
  }

  // /documents/:id (and sub-resources) + bulk routes
  if (segments[0] === 'documents') {
    if (segments.length === 1) {
      if (method === 'DELETE') {
        const ids = readIds(body)
        await assertDelegatedDocumentAccess(service, user, ids, disconnect)
        return service.deleteDocuments(ids, deleteOptions(body))
      }
      return undefined
    }
    if (segments.length === 2 && segments[1] === 'delete-impact' && method === 'POST') {
      const ids = readIds(body)
      await assertDelegatedDocumentAccess(service, user, ids, disconnect)
      return service.getDeleteImpacts(ids)
    }
    if (segments.length === 2 && segments[1] === 'reindex' && method === 'POST') {
      const ids = readIds(body)
      for (const id of ids) if (!(await canAccessDocument(service, user, id, disconnect))) throw new NotFoundError('document not found')
      return service.withSourceAccess(user, () => service.reindexDocuments(ids, disconnect))
    }
    const documentId = segments[1]
    // Citations, chunk previews, evidence and the original file all flow
    // through here: a document the user may not read does not exist for them.
    if (method === 'DELETE') await assertDelegatedDocumentAccess(service, user, [documentId], disconnect)
    if (method !== 'DELETE' && !(await canAccessDocument(service, user, documentId, disconnect))) {
      throw new NotFoundError('document not found')
    }
    if (segments.length === 4 && segments[2] === 'artifacts' && method === 'GET') {
      const revision = query.get('revision')
      if (revision === null || revision === '') throw new InvalidRequestError('evidence revision is required')
      return { rawDownload: true, inline: true, ...await service.getEvidenceAsset(documentId, segments[3]!, revision) } satisfies RawDownload
    }
    // A Recall page link can outlive its parsed source. Check the span
    // revision before opening bytes, an initial page or a text projection.
    const processing = query.get('processingRevision')
    if (method === 'GET' && processing !== null && ['raw', 'citation-view', 'text-window'].includes(segments[2] ?? '')
      && (!processing || service.getDocumentHeader(documentId).processing?.revision !== processing)) {
      throw new DocumentChangedError(true)
    }
    const publication = query.get('publication') ?? undefined
    if (method === 'GET' && publication !== undefined && (segments.length === 2 || segments[2] === 'chunks')
      && documentRevision(service.getDocumentHeader(documentId)) !== publication) {
      throw new DocumentChangedError()
    }
    if (segments.length === 2) {
      if (method === 'GET') {
        const rawTextLimit = readIntQuery(query, 'rawTextLimit') ?? 2_000_000
        // The document response can be huge (rawText plus every chunk). Default
        // to metadata and a bounded text prefix; callers that render the full
        // source ask explicitly for chunks and a larger limit.
        const includeChunks = query.get('includeChunks') === 'true'
        return redactDocumentForReader(service.getDocument(documentId, { includeChunks, rawTextLimit, chunkLimit: 128, includeEmbeddings: false }), user)
      }
      if (method === 'PATCH') return service.renameDocument(documentId, requiredTitle(body.title))
      if (method === 'DELETE') {
        return service.deleteDocument(documentId, deleteOptions(body, query.get('recursive') === 'true'))
          .then(() => ({ deleted: true }))
      }
      return undefined
    }
    if (segments.length === 3) {
      if (segments[2] === 'cancel' && method === 'POST') return service.cancelProcessing(documentId)
      if (segments[2] === 'evidence' && method === 'GET') {
        const pageIndex = strictIntQuery(query, 'pageIndex', 0, 100_000)
        const blockOffset = strictIntQuery(query, 'blockOffset', 0, 32 * 1024 * 1024)
        const maxTokens = strictIntQuery(query, 'maxTokens', 128, 4096)
        const blockId = query.get('blockId') ?? undefined
        if (blockOffset !== undefined && blockId === undefined) throw new InvalidRequestError('blockOffset requires blockId')
        return service.readDocumentEvidence(documentId, { revision: query.get('revision') ?? undefined, pageIndex, blockId, blockOffset, maxTokens })
      }
      if (segments[2] === 'chunks' && method === 'GET') {
        // Keep vector exports explicit and page them independently of previews.
        const withEmbeddings = query.get('includeEmbeddings') === 'true'
        const max = withEmbeddings ? 128 : 500
        const limit = strictIntQuery(query, 'limit', 1, max) ?? max
        const offset = strictIntQuery(query, 'offset', 0, 10_000_000) ?? 0
        const chunkId = query.get('chunkId') ?? undefined
        if (chunkId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkId)) throw new InvalidRequestError('invalid chunkId')
        return service
          .listChunks(documentId, limit, offset, chunkId, withEmbeddings)
          .map(chunk => withEmbeddings ? chunk : (({ embedding: _embedding, ...rest }) => rest)(chunk))
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') throw new InvalidRequestError('mode must be reparse or rechunk')
        return service.withSourceAccess(user, () => service.reindexDocument(documentId, { retrySubmission: body.mode === 'reparse', mode: body.mode as 'reparse' | 'rechunk' | undefined }))
      }
      if (segments[2] === 'sync-settings' && method === 'PUT') {
        if (typeof body.intervalMinutes !== 'number' || ![0, 5, 15, 60].includes(body.intervalMinutes)) {
          throw new InvalidRequestError('intervalMinutes must be 0, 5, 15 or 60')
        }
        return service.setDirectorySyncInterval(documentId, body.intervalMinutes)
      }
      if (segments[2] === 'rescan') {
        if (method === 'GET') return redactDirectoryScanSnapshot(service.getDirectoryRescan(documentId), user)
        if (method === 'POST') {
          if (body.runId !== undefined && (typeof body.runId !== 'string' || body.runId.length === 0 || body.runId.length > 128)) {
            throw new InvalidRequestError('runId must be a non-empty string of at most 128 characters')
          }
          return service.withSourceAccess(user, () => redactDirectoryScanSnapshot(service.startDirectoryRescan(documentId, body.runId as string | undefined, user), user))
        }
      }
      if (segments[2] === 'delete-impact' && method === 'GET') {
        const impact = service.getDeleteImpact(documentId)
        // Aggregate chunk/raw counts cover hidden descendants; readers get the
        // delete decision fields without the totals.
        if (user.permissions.includes('settings')) return impact
        const { revision: _revision, ...visible } = impact
        return { ...visible, directories: 0, files: 0, chunks: 0, rawSnapshots: 0 }
      }
      if (segments[2] === 'refresh' && method === 'POST') return service.refreshUrlDocument(documentId)
      if (segments[2] === 'text-window' && method === 'GET') {
        const before = strictIntQuery(query, 'before', 0, Number.MAX_SAFE_INTEGER)
        const after = strictIntQuery(query, 'after', 0, Number.MAX_SAFE_INTEGER)
        if (before !== undefined && after !== undefined) throw new InvalidRequestError('choose one direction')
        const chunkId = query.get('chunkId') ?? undefined
        if (chunkId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkId)) throw new InvalidRequestError('invalid chunkId')
        const result = await service.getCitationText(documentId, {
          page: strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX),
          chunkId, before, after, revision: query.get('revision') ?? undefined,
          quoteOnly: query.get('quoteOnly') === '1', quote: exactCitationQuery(query), excerpt: query.get('excerpt') ?? undefined, quoteHint: query.get('quoteHint')?.slice(0, 1_000),
        }, disconnect)
        return { ...result, title: safeSourceText(result.title) }
      }
      if (segments[2] === 'citation-view' && method === 'GET') {
        const chunkId = query.get('chunkId') ?? undefined
        if (chunkId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkId)) {
          throw new InvalidRequestError('invalid chunkId')
        }
        const page = strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX)
        const quote = exactCitationQuery(query)
        if (query.get('original') === '1') {
          const view = await service.getCitationOriginal(documentId, disconnect)
          if (view) return view
        }
        return service.getCitationView(documentId, chunkId, page, quote, disconnect, citationHint(query.get('hint')), query.get('quoteHint')?.slice(0, 1_000), query.get('excerpt') ?? undefined, query.get('quoteOnly') === '1')
      }
      if (segments[2] === 'page-image' && method === 'GET') {
        const page = strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX) ?? 0
        const image = await service.getDocumentPageImage(documentId, page, query.get('revision') ?? undefined, disconnect)
        if (image === undefined) throw new SourceUnavailableError()
        return {
          rawDownload: true,
          inline: true,
          bytes: image.png,
          fileName: `page-${String(page + 1)}.png`,
          mimeType: 'image/png',
        } satisfies RawDownload
      }
      if (segments[2] === 'raw' && method === 'GET') {
        // The segment is a store key, never a filesystem path. Reject anything
        // outside the document-id alphabet before touching the raw store, then
        // let a missing file surface as a clear "source unavailable" page for
        // browser navigation instead of the generic JSON no-route envelope.
        if (!isValidDocumentId(documentId)) throw new SourceUnavailableError()
        const raw = await service.openRawDownload(documentId, disconnect, publication)
        if (raw === undefined) throw new SourceUnavailableError()
        // `?inline=1` serves the bytes for in-panel embedding (Cherry's file
        // preview); the default stays an attachment download.
        return { rawDownload: true, inline: query.get('inline') === '1', ...raw }
      }
    }
    return undefined
  }

  // /search
  if (segments[0] === 'search' && segments.length === 1 && method === 'POST') {
    // `request.query.trim()` is the service's first statement; an absent query
    // used to surface as an internal TypeError reported as a 500.
    if (typeof body.query !== 'string' || body.query.trim() === '') {
      throw new InvalidRequestError('search requires a non-empty "query"')
    }
    // The service treats an over-long query as a programming error (500); it
    // is a client mistake and belongs in the 400 bucket.
    if (body.query.length > 2000) throw new InvalidRequestError('search query must not exceed 2000 characters')
    const queries = optionalStringList(body.queries, 'queries')
    if (queries !== undefined) {
      if (queries.length > 16) throw new InvalidRequestError('queries must contain at most 16 entries')
      if (queries.some(entry => entry.length > 2000)) throw new InvalidRequestError('each extra query must not exceed 2000 characters')
    }
    assertSearchScope(body.baseId, optionalStringList(body.baseIds, 'baseIds'))
    if (body.mode !== undefined && !['auto', 'lexical', 'vector', 'hybrid'].some(mode => mode === body.mode)) throw new InvalidRequestError('invalid search mode')
    if (body.mmr !== undefined && typeof body.mmr !== 'boolean') throw new InvalidRequestError('mmr must be a boolean')
    if (body.topK !== undefined && !Number.isSafeInteger(body.topK)) throw new InvalidRequestError('topK must be an integer')
    if (body.threshold !== undefined && !Number.isFinite(body.threshold)) throw new InvalidRequestError('threshold must be a finite number')
    if (body.filter !== undefined) {
      if (typeof body.filter !== 'object' || body.filter === null || Array.isArray(body.filter)) {
        throw new InvalidRequestError('filter must be an object')
      }
      const filter = body.filter as Record<string, unknown>
      for (const key of ['docIds', 'excludeDocIds', 'titleExcludes']) optionalStringList(filter[key], 'filter.' + key)
      const sources = optionalStringList(filter.sourceTypes, 'filter.sourceTypes')
      if (sources?.some(source => !['text', 'file', 'url', 'directory'].includes(source))) throw new InvalidRequestError('invalid filter.sourceTypes entry')
      if (filter.titleIncludes !== undefined && typeof filter.titleIncludes !== 'string') throw new InvalidRequestError('filter.titleIncludes must be a string')
      for (const key of ['updatedAfter', 'updatedBefore']) {
        if (filter[key] !== undefined && !Number.isSafeInteger(filter[key])) throw new InvalidRequestError('filter.' + key + ' must be an epoch millisecond')
      }
    }
    const timeout = SEARCH_TIMEOUT_MS
    const execution = { signal: AbortSignal.any([disconnect, AbortSignal.timeout(timeout)]), deadlineAt: Date.now() + timeout }
    execution.signal.throwIfAborted()
    const result = await (typeof service.searchAuthorized === 'function'
      ? service.searchAuthorized(user, body as unknown as SearchRequest, execution)
      : service.search(body as unknown as SearchRequest, execution))
    execution.signal.throwIfAborted()
    if (Date.now() >= execution.deadlineAt) throw new DOMException('Search timed out', 'TimeoutError')
    return { ...result, hits: result.hits.map(hit => {
      const citationPath = service.citationPathFor?.(hit)
      return citationPath ? { ...hit, citationPath } : hit
    }) }
  }

  return undefined
}

/** A citation target that cannot be served. Rendered as a human-readable page
 *  for browser navigation and as the usual JSON envelope for API callers. */
export class SourceUnavailableError extends Error {
  readonly code = 'not_found'
  constructor() {
    super('source unavailable')
    this.name = 'SourceUnavailableError'
  }
}

/** Browser response for an unavailable or replaced original file. This is a
 *  destination for a citation click, so it must explain the state instead of
 *  presenting a broken download. */
function writeSourceUnavailable(req: IncomingMessage, res: ServerResponse, changed?: DocumentChangedError): void {
  const acceptsHtml = (req.headers.accept ?? '')
    .split(',')
    .some(part => part.trim().toLowerCase().startsWith('text/html'))
  if (!acceptsHtml) {
    if (changed) writeJson(res, 409, { ok: false, error: {
      code: 'conflict', message: changed.message, ...(changed.supersededCitation && { reason: 'superseded_citation' }),
    } })
    else writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'source unavailable' } })
    return
  }
  const body = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="color-scheme" content="light dark"><title>Source unavailable</title></head>'
    + '<body style="font-family:system-ui,sans-serif;line-height:1.5;margin:2rem auto;max-width:40rem;padding:0 1rem">'
    + '<h1>Source unavailable</h1>'
    + (changed?.supersededCitation ? '<p>The cited version has changed. Search again to open the current source.</p>'
      : changed ? '<p>This document changed. Reload the citation or search again to open the current version.</p>'
      : '<p>The original file for this citation is no longer stored in this knowledge base.</p>'
        + '<p>Search the knowledge base again, or re-import the document, to restore the source.</p>')
    + '</body></html>'
  res.writeHead(changed ? 409 : 404, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  })
  res.end(body)
}

function optionalStringList(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new InvalidRequestError(`${name} must be an array of strings`)
  }
  return value
}

/**
 * Largest JSON body a route may carry. Only the two upload routes accept a
 * base64 payload; credential routes are unauthenticated and must stay tiny so
 * a remote caller cannot make the process buffer the upload ceiling before
 * the first permission check.
 */
function bodyLimitFor(segments: string[]): number {
  const first = segments[0] ?? ''
  if (first === 'auth' || first === 'onedrive') return AUTH_BODY_BYTES
  if (first === 'import') return UPLOAD_BODY_BYTES
  if (first === 'bases' && (segments[2] === 'files-batch' || segments[2] === 'documents')) return UPLOAD_BODY_BYTES
  return JSON_BODY_BYTES
}

/**
 * Whether the session cookie must carry `Secure`. Direct TLS is always secure;
 * a loopback peer may be a TLS-terminating reverse proxy, so its
 * `X-Forwarded-Proto` is trusted (a remote peer's is not).
 */
function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.')
}

function requestIsSecure(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted === true) return true
  const peer = req.socket?.remoteAddress ?? ''
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false
  const forwardedHeader = req.headers['x-forwarded-proto']
  const forwardedValue = Array.isArray(forwardedHeader) ? forwardedHeader[0] ?? '' : forwardedHeader ?? ''
  const forwarded = forwardedValue.split(',')[0]?.trim().toLowerCase()
  return forwarded === 'https'
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const mediaType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType === '') return {}
  if (mediaType !== 'application/json') throw new InvalidRequestError('content type must be application/json')
  // Refuse a declared oversized body before buffering a single chunk. A
  // chunked request has no length; readBody enforces the same bound as it
  // reads, so a lying/absent header cannot exceed it either.
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) throw new InvalidRequestError('request body too large')
  const text = await readBody(req, maxBytes)
  if (text.trim().length === 0) return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new InvalidRequestError('body is not valid JSON')
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new InvalidRequestError('body must be a JSON object')
  return body as Record<string, unknown>
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    if (size > maxBytes) throw new InvalidRequestError('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
  res.end(JSON.stringify(payload))
}

/** Readers get retrieval settings, never provider credentials or storage
 *  paths. Administrators (and trusted local installs) get the full config. */
export type ReaderKnowledgeConfig = ReturnType<typeof readerConfig>
function configFor(service: KnowledgeService, user: SessionUser): (KnowledgeConfig | ReaderKnowledgeConfig) & { researchIndexerOnly?: boolean } {
  const config = service.getConfig()
  if (authModeOf(service) === 'none' || user.permissions.includes('settings')) {
    return process.env.DSH_KNOWLEDGE_INDEXER_ONLY === '1' ? { ...config, researchIndexerOnly: true } : config
  }
  return readerConfig(config)
}

function readerConfig(config: KnowledgeConfig) {
  // Readers get the behavior settings their client uses (chunking, modes,
  // toggles) and nothing that reveals server paths, AD files, storage
  // locations, or credentials. Endpoints lose userinfo and query strings.
  return {
    embeddingProvider: config.embeddingProvider,
    embeddingBaseUrl: displayUrl(config.embeddingBaseUrl),
    embeddingApiKey: '',
    rerankApiKey: '',
    embeddingModel: config.embeddingModel,
    rerankModel: config.rerankModel,
    rerankCandidates: config.rerankCandidates,
    rerankBaseUrl: displayUrl(config.rerankBaseUrl),
    localEmbeddingDevice: config.localEmbeddingDevice,
    localEmbeddingLanes: config.localEmbeddingLanes,
    localEmbeddingCpuInstances: config.localEmbeddingCpuInstances,
    localEmbeddingCpuThreads: config.localEmbeddingCpuThreads,
    localEmbeddingCpuReserve: config.localEmbeddingCpuReserve,
    localEmbeddingMainGpu: config.localEmbeddingMainGpu,
    localEmbeddingMainGpuMinFreeMiB: config.localEmbeddingMainGpuMinFreeMiB,
    localRerankTimeoutMs: config.localRerankTimeoutMs,
    localWorkerIdleTimeoutMs: config.localWorkerIdleTimeoutMs,
    chunkSeparator: config.chunkSeparator,
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
    smartChunk: config.smartChunk,
    structuredChunking: config.structuredChunking,
    documentProcessorProvider: config.documentProcessorProvider,
    topK: config.topK,
    searchMode: config.searchMode,
    similarityThreshold: config.similarityThreshold,
    mmrDiversity: config.mmrDiversity,
    rrfVectorWeight: config.rrfVectorWeight,
    embeddingBatchSize: config.embeddingBatchSize,
    siblingChunks: config.siblingChunks,
    semanticChunk: config.semanticChunk,
    semanticChunkThreshold: config.semanticChunkThreshold,
    chunkTokenLimit: config.chunkTokenLimit,
    importConcurrency: config.importConcurrency,
    urlRefreshHours: config.urlRefreshHours,
    autoRetrieve: config.autoRetrieve,
    autoRetrieveMode: config.autoRetrieveMode,
    autoRetrieveWeight: config.autoRetrieveWeight,
    ...(process.env.DSH_KNOWLEDGE_INDEXER_ONLY === '1' && { researchIndexerOnly: true }),
    researchPlacement: config.researchPlacement,
    researchDisconnectSeconds: config.researchDisconnectSeconds,
    autoRetrieveCitation: config.autoRetrieveCitation,
    acknowledgeFirst: config.acknowledgeFirst,
    injectUsagePrompt: config.injectUsagePrompt,
    collapseWorking: config.collapseWorking,
  }
}

function readUploadConflict(value: unknown): AddFilesRequest['conflict'] {
  if (value === undefined || value === 'keep' || value === 'rename' || value === 'replace' || value === 'detect') return value
  throw new InvalidRequestError('conflict must be keep, rename, replace or detect')
}

function readUploadItems(rawFiles: readonly unknown[], conflict: AddFilesRequest['conflict'], route: string): AddFilesItem[] {
  if (!rawFiles.length) throw new InvalidRequestError(`${route} requires at least one file`)
  return rawFiles.map((file, index) => {
    if (typeof file !== 'object' || file === null || typeof (file as AddFilesItem).fileName !== 'string') {
      throw new InvalidRequestError(`${route} entry ${index} requires a string fileName`)
    }
    const entry = file as AddFilesItem
    if (typeof entry.contentBase64 !== 'string' && (conflict !== 'detect' || entry.contentBase64 !== undefined)) {
      throw new InvalidRequestError(`${route} entry ${index} requires contentBase64 unless conflict is "detect"`)
    }
    return {
      fileName: entry.fileName,
      ...(typeof entry.mimeType === 'string' ? { mimeType: entry.mimeType } : {}),
      ...(typeof entry.contentBase64 === 'string' ? { contentBase64: entry.contentBase64 } : {}),
    }
  })
}

// Only omission selects the default library or the top-level folder.
function destinationId(body: Record<string, unknown>, key: 'baseId' | 'parentDirectoryId'): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new InvalidRequestError(`${key} must be a nonempty string`)
  return value
}

function deleteOptions(body: Record<string, unknown>, queryRecursive = false) {
  const recursive = queryRecursive || body.recursive === true
  const revisions = body.revisions
  if (revisions === undefined && !recursive) return { recursive }
  if (!revisions || typeof revisions !== 'object' || Array.isArray(revisions)
    || Object.values(revisions).some(value => typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))) {
    throw new InvalidRequestError('Supply revisions from the delete preview before confirming recursive deletion')
  }
  return { recursive, revisions: revisions as Record<string, string> }
}

function readIds(body: Record<string, unknown>): string[] {
  // Never shorten a selection silently, especially before a bulk delete.
  const ids = optionalStringList(body.ids, 'ids')
  if (!ids?.length || ids.some(id => !id.trim())) {
    throw new InvalidRequestError('ids must be a nonempty array of nonblank document IDs')
  }
  return ids
}

function readIntQuery(query: URLSearchParams, key: string): number | undefined {
  const raw = query.get(key)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

function citationHint(raw: string | null): number | undefined {
  if (raw === null || !/^[0-9]{1,6}$/.test(raw)) return undefined
  const page = Number(raw)
  return page <= MAX_CITATION_PAGE_INDEX ? page : undefined
}

function exactCitationQuery(query: URLSearchParams): string | undefined {
  const quote = query.get('quote') ?? undefined
  if (quote && quote.length > 2_000) throw new InvalidRequestError('An exact citation quote cannot exceed 2,000 UTF-16 units')
  return quote
}

function strictIntQuery(query: URLSearchParams, key: string, min: number, max: number): number | undefined {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  if (raw.trim() === '' || !Number.isInteger(value) || value < min || value > max) throw new InvalidRequestError(`invalid ${key}`)
  return value
}

// A directory status may span descendants with different access rights.
function redactDirectorySyncRun(run: NonNullable<DirectoryScanSnapshot['last']>): NonNullable<DirectoryScanSnapshot['last']> {
  const { error: _error, unprocessed: _unprocessed, ...rest } = run
  return { ...rest, countsRedacted: true, created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0 }
}

function redactedJobOutcome(job: {
  kind: string; baseId: string; startedAt: number; done: boolean; cancelled: boolean
  suspended?: boolean; partial?: boolean; cancelCleanupPending?: boolean; errors: number
}) {
  return {
    kind: job.kind, baseId: job.baseId, startedAt: job.startedAt, done: job.done, cancelled: job.cancelled,
    ...(job.cancelCleanupPending && { cancelCleanupPending: true }),
    ...(job.suspended && { suspended: true }), partial: !!job.partial || job.errors > 0, countsRedacted: true,
    total: 0, skipped: 0, imported: 0, current: '',
  }
}

function redactDirectoryScanSnapshot(snapshot: DirectoryScanSnapshot, user: SessionUser | undefined): DirectoryScanSnapshot {
  if (user?.permissions.includes('settings')) return snapshot
  const { lastPath: _path, ...active } = snapshot.active ?? {}
  return {
    ...(snapshot.last ? { last: redactDirectorySyncRun(snapshot.last) } : {}),
    ...(snapshot.active ? { active: { ...active, processed: 0, countsRedacted: true } as NonNullable<DirectoryScanSnapshot['active']> } : {}),
  }
}

// Explicit projection for both summary and detail. A new persistence field
// must never silently become part of the reader API.
function redactDocumentForReader(document: DocumentDetail | DocumentSummary, user: SessionUser | undefined): unknown {
  if (user?.permissions.includes('settings')) return document
  const fields = [
    'id', 'baseId', 'title', 'sourceType', 'fileName', 'parentDirectoryId', 'syncIntervalMinutes',
    'charCount', 'tokenCount', 'chunkCount', 'childCount', 'embedded', 'errorCode', 'status',
    'indexingProgress', 'indexingPhase', 'createdAt', 'updatedAt', 'publication', 'rawText', 'rawTextTruncated', 'chunks',
  ]
  const summary = 'embedded' in document ? document : undefined
  const scan = summary?.directoryScan
  const processing = document.processing
  const safeUrl = document.url ? safeSourceText(document.url) : undefined
  return {
    ...Object.fromEntries(Object.entries(document).filter(([key]) => fields.includes(key))),
    ...(safeUrl ? { url: safeUrl, ...(document.title === document.url ? { title: safeUrl } : {}) } : {}),
    ...(document.sourcePath ? { sourceBound: true } : {}),
    ...(document.lastDirectorySync ? { lastDirectorySync: redactDirectorySyncRun(document.lastDirectorySync) } : {}),
    ...(scan ? { directoryScan: redactDirectoryScanSnapshot({ active: scan }, user).active } : {}),
    ...(summary?.embeddingError ? { embeddingError: summary.errorCode ?? 'indexing_failed' } : {}),
    ...(processing ? { processing: {
      revision: processing.revision, provider: processing.provider, parsedAt: processing.parsedAt,
      completeness: processing.completeness, pageCount: processing.pageCount, processedPages: processing.processedPages,
      warnings: processing.warnings.map(warning => ({ code: warning.code, message: warning.code })),
    } } : {}),
  }
}

// Settings administrators retain editable fields on write responses.
// Graph checkpoints belong only to the synchronization service.
function baseResponse(base: KnowledgeBase, user: SessionUser): KnowledgeBase {
  const config = base.config
  if (!config) return base
  if (!user.permissions.includes('settings')) return { ...base, config: redactBaseConfig(config) }
  if (!config.sharepoint) return base
  return { ...base, config: { ...config, sharepoint: visibleDrive(config.sharepoint) } }
}

/** Strip absolute paths, URL query strings and raw sync errors from a summary
 *  for readers. */
function redactBaseSummary(summary: BaseSummary, user: SessionUser | undefined): BaseSummary {
  if (user?.permissions.includes('settings') === true) return summary
  const config = summary.config && redactBaseConfig(summary.config)
  if (!summary.sourceInfo) return { ...summary, config }
  return {
    ...summary, config,
    sourceInfo: summary.sourceInfo.map(line => {
      const { sourcePath: _sourcePath, lastDirectorySync, ...rest } = line
      const run = lastDirectorySync === undefined ? undefined : redactDirectorySyncRun(lastDirectorySync)
      return {
        ...rest,
        text: safeSourceText(line.text),
        ...(run !== undefined ? { lastDirectorySync: run } : {}),
      }
    }),
  }
}

function safeSourceText(text: string): string {
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return `${url.origin}${url.pathname}`
  } catch { /* not a URL */ }
  const parts = text.split(/[\\/]/).filter(Boolean)
  return parts.length === 0 ? text : parts[parts.length - 1]!
}
