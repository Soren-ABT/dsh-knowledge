/**
 * JSON HTTP surface for the knowledge service, served on the same origin as
 * the browser panel at `/knowledge/*`. Responses use a uniform envelope:
 * `{ ok: true, value }` on success, `{ ok: false, error: { code, message } }`
 * on failure.
 * @module dsh-knowledge/knowledge/http
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { lookup } from 'node:dns/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP, SocketAddress } from 'node:net'
import { listingRevisions, sendStoredList } from './http-list-response.js'
import { isBlockedUrlHost, normalizeHostname, withValidatedHost } from './net.js'
import type { KnowledgeService } from './index.js'
import { ConflictError, DirectorySourceError, InvalidRequestError, NotFoundError } from './service-errors.js'
export { InvalidRequestError } from './service-errors.js'
import { StorageUnavailableError } from './store.js'
import { mimeTypeForFileName } from './parse.js'
import type { ConfigOverrides } from './domain.js'
import { EvidenceRequestError } from './evidence.js'
import { DeploymentError } from './mineru-deployment-plan.js'
import { requireLocalManagement } from './mineru-management-security.js'
import { AuthError } from './auth/service.js'
import { DOCUMENT_ROW_BYTES } from './storage-estimate.js'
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
import { OneDriveError } from './onedrive-graph.js'
import { ONE_DRIVE_CALLBACK, oneDriveCallback, oneDriveConfig } from './onedrive.js'
import type {
  AddFileDocumentRequest,
  AddFilesItem,
  AddFilesRequest,
  AddTextDocumentRequest,
  AuthMode,
  BaseConfig,
  BaseSummary,
  CreateBaseRequest,
  DirectoryScanProgress,
  DirectoryScanSnapshot,
  DirectorySyncResult,
  DirectorySyncRun,
  EmbeddingProvider,
  ImportUrlRequest,
  KnowledgeConfig,
  SearchRequest,
  SharePointSource,
  SharePointSyncRun,
  UpdateBaseRequest,
} from './types.js'

/** Headroom for a base64 file upload plus envelope. */
const UPLOAD_BODY_BYTES = 32 * 1024 * 1024
/** General JSON routes never carry file uploads. */
const JSON_BODY_BYTES = 256 * 1024
/** Auth and OneDrive routes stay strictly bounded. */
const AUTH_BODY_BYTES = 16 * 1024
const SECRET_MASK_SENTINEL = '********'

const ALL_SECRET_CONFIG_KEYS = [
  ['sharepointClientSecret', 'hasSharepointClientSecret'],
  ['embeddingApiKey', 'hasEmbeddingApiKey'],
  ['rerankApiKey', 'hasRerankApiKey'],
  ['mineruApiKey', 'hasMineruApiKey'],
  ['mineruLocalApiKey', 'hasMineruLocalApiKey'],
  ['imageCaptionApiKey', 'hasImageCaptionApiKey'],
  ['evidenceVerifierApiKey', 'hasEvidenceVerifierApiKey'],
  ['notificationWebhookUrl', 'hasNotificationWebhookUrl'],
] as const

const BASE_SECRET_KEYS = [
  'embeddingApiKey',
  'rerankApiKey',
  'mineruApiKey',
  'mineruLocalApiKey',
  'imageCaptionApiKey',
  'evidenceVerifierApiKey',
  'notificationWebhookUrl',
  'ovModelDir',
  'ovPython',
] as const

const BASE_DISPLAY_URL_KEYS = [
  'embeddingBaseUrl',
  'rerankBaseUrl',
  'mineruApiHost',
  'mineruLocalUrl',
  'imageCaptionBaseUrl',
] as const

export function knowledgeRoute(service: KnowledgeService): WebRoute {
  return {
    kind: 'prefix',
    path: '/knowledge',
    handler: (req, res) => { void handleRequest(service, req, res) },
  }
}

async function handleRequest(service: KnowledgeService, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Capture the peer IP synchronously before the first await so a fast TCP RST
  // cannot clear req.socket.remoteAddress before security guards inspect it.
  const peerAddress = req.socket?.remoteAddress
  let search: AbortController | undefined
  let requestAbort: AbortController | undefined
  const abortSearch = (): void => { search?.abort(); requestAbort?.abort() }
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
    const mode = authModeOf(service)

    // DNS-rebinding & CSRF boundary (before /knowledge/auth and route dispatch):
    // - In authMode='none', require loopback peer, loopback/configured Host, and
    //   no proxy forwarding headers on real sockets (failing closed on TCP RST
    //   or HTTP/1.0 missing Host while preserving synthetic req.socket === undefined mocks).
    // - On all requests in authMode='none' and all non-GET/HEAD requests in every
    //   mode, reject cross-site Sec-Fetch-Site and null/mismatched Origin headers.
    if (mode === 'none') requireTrustedKnowledgeRequest(req, peerAddress)
    if (mode === 'none' || (method !== 'GET' && method !== 'HEAD')) {
      requireSameOriginBrowserRequest(req)
    }

    // Delegated OneDrive OAuth redirect callback (returns strict CSP nonce HTML).
    if (method === 'GET' && pathname === ONE_DRIVE_CALLBACK && mode !== 'none' && oneDriveConfig()) {
      const { html, nonce } = oneDriveCallback()
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      })
      res.end(html)
      return
    }

    // Public authentication endpoints (/knowledge/auth/*).
    if (segments[0] === 'auth') {
      const rawPath = (req.url ?? '').split('?')[0]
      if (url.hash !== '' || rawPath !== '/knowledge/' + segments.join('/')) {
        throw new InvalidRequestError('Invalid authentication path')
      }
      const authBody = method === 'GET' ? undefined : await readJson(req, AUTH_BODY_BYTES)
      await handleAuth(service, req, res, method, segments, authBody ?? {}, peerAddress)
      return
    }

    // Authenticate and authorize when opt-in auth mode is enabled ('local' | 'ad').
    let user: SessionUser | undefined
    if (mode !== 'none') {
      user = service.auth?.authenticate?.(req)
      if (user === undefined) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
      const required = requiredPermission(method, segments)
      if (required !== undefined) {
        const allowed = Array.isArray(required) ? required : [required]
        if (!allowed.some(permission => user!.permissions.includes(permission))) {
          const label = allowed.length === 1 ? `"${allowed[0]}"` : allowed.map(p => `"${p}"`).join(' or ')
          throw new AuthError(403, 'forbidden', `Your account lacks the ${label} permission`)
        }
      }
    }

    if (segments[0] === 'processors' && segments[1] === 'managed') requireLocalManagement(req, service.managementBindHost)

    if (method === 'GET' && segments.length === 3 && segments[0] === 'bases' && segments[2] === 'documents') {
      if (res.destroyed) return
      if (mode !== 'none' && service.listDocumentsFor) {
        const docs = await service.listDocumentsFor(user, segments[1], service.auth?.requestSignal?.(req))
        const payload = user?.permissions.includes('settings') === true ? docs : docs.map(redactDocumentSummary)
        await sendStoredList(res, payload, req.headers['accept-encoding'])
        return
      }
      const condition = req.headers['if-none-match']
      const listing = service.documentListing?.(segments[1], listingRevisions(condition))
        ?? { documents: service.listDocuments(segments[1]) }
      await sendStoredList(res, condition?.trim() === '*' ? undefined : listing.documents,
        req.headers['accept-encoding'], listing.revision)
      return
    }

    const body = method === 'GET' ? undefined : await readJson(req, bodyLimitFor(segments))
    // A completed POST body closes the request stream even on success.
    // Watch the response instead. Never cancel a write on client disconnect.
    if ((method === 'POST' && segments[0] === 'search') || segments[0] === 'onedrive') {
      if (res.destroyed) return
      search = new AbortController()
      requestAbort = new AbortController()
      res.once('close', abortSearch)
    }
    const sessionSignal = mode !== 'none' ? service.auth?.requestSignal?.(req) : undefined
    const effectiveSignal = search?.signal && sessionSignal
      ? AbortSignal.any([search.signal, sessionSignal])
      : search?.signal ?? sessionSignal
    const value = await route(service, method, segments, body ?? {}, url.searchParams, effectiveSignal, user, mode)
    if (res.destroyed) return
    if (value === undefined) {
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `no route for ${method} ${pathname}` } })
      return
    }
    if (isRawDownload(value)) {
      const { bytes, fileName, mimeType, inline } = value
      res.writeHead(200, {
        'content-type': mimeTypeForFileName(fileName, mimeType) ?? 'application/octet-stream',
        'content-disposition': inline === true
          ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
          : `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'content-length': String(bytes.byteLength),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-security-policy': "sandbox; default-src 'none'",
      })
      res.end(Buffer.from(bytes))
      return
    }
    // Do not negotiate compression on settings, echoed requests, errors,
    // raw downloads or any other route which may combine secrets with input.
    if (method === 'GET' && segments.length === 3 && Array.isArray(value) &&
        segments[0] === 'documents' && segments[2] === 'chunks') {
      await sendStoredList(res, value, req.headers['accept-encoding'])
      return
    }
    writeJson(res, 200, { ok: true, value })
  } catch (error) {
    if (res.destroyed || res.writableEnded) return
    // Once a streamed success has started, a second JSON envelope would
    // corrupt it. A closed socket tells the caller to discard the fragment.
    if (res.headersSent) { res.destroy(); return }
    if (error instanceof AuthError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof OneDriveError) {
      writeJson(res, error.status === 401 ? 409 : error.status,
        { ok: false, error: { code: 'onedrive', message: error.message } })
      return
    }
    if (error instanceof DeploymentError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof EvidenceRequestError) {
      writeJson(res, error.code === 'not_found' ? 404 : 400, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // Same-name conflicts surface as 409 so callers can re-submit with a
    // conflict strategy instead of treating the import as a server error.
    if (error instanceof ConflictError) {
      writeJson(res, 409, { ok: false, error: { code: 'conflict', message: error.message } })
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
  } finally {
    if (search) res.off('close', abortSearch)
  }
}

/** Marker for a binary download response (the raw-file route). */
interface RawDownload {
  rawDownload: true
  bytes: Uint8Array
  fileName: string
  mimeType?: string
  /** Serve with `Content-Disposition: inline` for in-panel embedding. */
  inline?: boolean
}

function isRawDownload(value: unknown): value is RawDownload {
  return typeof value === 'object' && value !== null && (value as RawDownload).rawDownload === true
}

async function route(
  service: KnowledgeService,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  query: URLSearchParams,
  searchSignal?: AbortSignal,
  user?: SessionUser,
  authMode: AuthMode = 'none',
): Promise<unknown | undefined> {
  // /onedrive/* — delegated OneDrive connector (requires an authenticated session)
  if (segments[0] === 'onedrive' && segments.length === 2) {
    const action = segments[1]
    if (authMode === 'none') {
      if (action === 'status' && method === 'GET') return { enabled: false, phase: 'idle' }
      if (method === 'POST' && ['start', 'complete', 'preview', 'bind', 'sync', 'disconnect'].includes(action)) {
        throw new OneDriveError(403, 'A signed-in Knowledge session and OneDrive configuration are required.')
      }
      return undefined
    }
    const actor = user ?? service.auth?.authenticate?.({ headers: {} })
    if (!actor) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
    const signal = searchSignal ?? new AbortController().signal
    if (action === 'status' && method === 'GET') return service.oneDrive.status(actor)
    if (method === 'POST') {
      if (action === 'start') {
        const sessionSignal = service.auth.sessionSignal(actor)
        return service.oneDrive.start(actor, sessionSignal, signal)
      }
      if (action === 'complete') return service.oneDrive.complete(actor, body.callback, signal)
      if (action === 'preview') return service.oneDrive.preview(actor, body.path, signal)
      if (action === 'bind') return service.oneDrive.bind(actor, signal)
      if (action === 'sync') return service.syncOneDrive(actor, signal)
      if (action === 'disconnect') return service.oneDrive.disconnect(actor)
    }
    return undefined
  }

  // /sharepoint/resolve
  if (segments[0] === 'sharepoint' && segments[1] === 'resolve' && segments.length === 2 && method === 'POST') {
    if (typeof body.target !== 'string' || body.target.trim() === '') {
      throw new InvalidRequestError('sharepoint resolve requires a non-empty "target"')
    }
    return service.resolveSharePoint(body.target)
  }

  // /admin/users and /admin/auth-events
  if (segments[0] === 'admin') {
    if (segments[1] === 'users') {
      if (segments.length === 2 && method === 'GET') return service.listManagedUsers()
      if (segments.length === 3 && method === 'PUT') {
        const userId = segments[2]!.trim()
        if (!userId) throw new InvalidRequestError('userId is required')
        if (body.disabled !== undefined && typeof body.disabled !== 'boolean') {
          throw new InvalidRequestError('disabled must be a boolean')
        }
        if (body.storageLimitBytes !== undefined && body.storageLimitBytes !== null
          && (!Number.isSafeInteger(body.storageLimitBytes) || (body.storageLimitBytes as number) < 0)) {
          throw new InvalidRequestError('storageLimitBytes must be a non-negative integer or null')
        }
        return service.setManagedUser(userId, {
          ...(body.disabled !== undefined ? { disabled: body.disabled as boolean } : {}),
          ...(body.storageLimitBytes !== undefined ? { storageLimitBytes: body.storageLimitBytes as number | null } : {}),
        }, user)
      }
    }
    if (segments[1] === 'auth-events' && segments.length === 2 && method === 'GET') {
      return service.listAuthEvents(strictIntQuery(query, 'limit', 1, 1000) ?? 100)
    }
    return undefined
  }

  // /config
  if (segments[0] === 'processors' && segments[1] === 'managed' && segments.length === 3) {
    const action = segments[2]
    if (action === 'status' && method === 'GET') return service.mineruDeployment.status()
    if (method === 'POST') {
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
  if (segments.join('/') === 'processors/managed/plan' && method === 'POST') {
    if (typeof body.root !== 'string' || (body.existingModels !== undefined && typeof body.existingModels !== 'string')) throw new InvalidRequestError('root and existingModels must be directory paths')
    if (body.pythonExecutable !== undefined && typeof body.pythonExecutable !== 'string') throw new InvalidRequestError('pythonExecutable must be a Python path')
    const config = service.getConfig()
    return service.mineruDeployment.preflight({ root: body.root, existingModels: body.existingModels as string | undefined, pythonExecutable: body.pythonExecutable as string | undefined, hfEndpoint: config.hfEndpoint, pythonIndexUrl: config.mineruPythonIndexUrl })
  }
  if (segments[0] === 'config') {
    if (method === 'GET') return maskConfigForHttp(service.getConfig(), authMode)
    if (method === 'PUT') {
      if (body.vectorIndex !== undefined && body.vectorIndex !== 'exact' && body.vectorIndex !== 'int8' && body.vectorIndex !== 'compact') {
        throw new InvalidRequestError('vectorIndex must be exact, compact or int8')
      }
      const sanitized = sanitizeConfigWrite(body)
      const updated = await service.setConfig(sanitized as ConfigOverrides)
      return maskConfigForHttp(updated, authMode)
    }
    return undefined
  }

  if (segments[0] === 'processors' && segments[1] === 'check' && segments.length === 2 && method === 'POST') {
    if (body.baseId !== undefined && typeof body.baseId !== 'string') throw new InvalidRequestError('baseId must be a string')
    return service.checkProcessor(body.baseId as string | undefined)
  }

  // /knowledge-toggle (invocation on/off + pinned base scope)
  if (segments[0] === 'knowledge-toggle') {
    if (method === 'GET') {
      return { enabled: service.isEnabled(), enabledBaseIds: service.getEnabledBaseIds() }
    }
    if (method === 'PUT') {
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
      const enabledBaseIds = optionalStringList(body.enabledBaseIds, 'enabledBaseIds')
      await service.setInvocationSettings({ enabled: body.enabled, enabledBaseIds })
      return { enabled: service.isEnabled(), enabledBaseIds: service.getEnabledBaseIds() }
    }
    return undefined
  }

  // /groups
  if (segments[0] === 'groups') {
    if (method === 'GET') return service.listGroups()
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
  if (segments[0] === 'stats' && method === 'GET') {
    return authMode !== 'none' && service.statsFor
      ? service.statsFor(user, undefined, searchSignal)
      : service.stats()
  }

  // /local-model-status?model=...
  if (segments[0] === 'local-model-status' && method === 'GET') {
    return service.getLocalModelStatus(query.get('model') ?? undefined)
  }

  // /probe-embedding-dimensions — embed one probe text and return the vector
  // width (Cherry's dimension probe, run before a config save).
  if (segments[0] === 'probe-embedding-dimensions' && method === 'POST') {
    return withModelEndpoint(body.baseUrl, user, authMode, baseUrl => service.probeEmbeddingDimensions({
      ...(typeof body.provider === 'string' ? { provider: body.provider as EmbeddingProvider } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
    }))
  }

  // /local-models (list) and /local-models/download|remove|cancel?model=...
  if (segments[0] === 'local-models') {
    if (segments[1] === 'cache-directory' && segments.length === 2 && method === 'POST') {
      if (body.path !== undefined && typeof body.path !== 'string') throw new InvalidRequestError('path must be a directory path string')
      return service.prepareLocalModelCacheDirectory(body.path as string | undefined)
    }
    if (method === 'GET') return service.listLocalModels()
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
      return service.migrateLocalModels(typeof body.to === 'string' ? body.to : '')
    }
    return undefined
  }

  // /local-ocr (status/download/remove) — scanned-PDF OCR models
  if (segments[0] === 'local-ocr') {
    if (method === 'GET' && segments.length === 1) return service.getOcrStatus()
    if (segments[1] === 'download' && method === 'POST') return service.downloadOcr()
    if (segments[1] === 'remove' && method === 'DELETE') return service.deleteOcr()
    return undefined
  }

  // /local-ollama (pull/tags/status) — Ollama model management
  if (segments[0] === 'local-ollama') {
    if (segments[1] === 'tags' && method === 'GET') {
      const tagsUrl = query.get('baseUrl') ?? ''
      return { models: await withModelEndpoint(tagsUrl, user, authMode, url => service.listOllamaModels(url)) }
    }
    if (segments[1] === 'pull' && method === 'POST') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new Error('ollama model name is empty')
      // Fire-and-forget with status polling (same posture as local models).
      return withModelEndpoint(body.baseUrl, user, authMode, url => {
        void service.pullOllamaModel(model, url).catch(() => {})
        return { started: true }
      })
    }
    if (segments[1] === 'pull' && method === 'DELETE') {
      const model = query.get('model') ?? ''
      if (model === '') throw new Error('ollama model name is empty')
      service.cancelOllamaPull(model)
      return { cancelled: true }
    }
    if (segments[1] === 'delete' && method === 'DELETE') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new Error('ollama model name is empty')
      await withModelEndpoint(body.baseUrl, user, authMode, url => service.deleteOllamaModel(model, url))
      return { deleted: true }
    }
    if (segments[1] === 'status' && method === 'GET') {
      return service.getOllamaPullStatus(query.get('model') ?? '')
    }
    if (segments[1] === 'pulls' && method === 'GET') {
      return { pulls: service.activeOllamaPulls() }
    }
    return undefined
  }

  // /model-suggestions
  if (segments[0] === 'model-suggestions' && method === 'GET') {
    return service.modelSuggestions()
  }

  // /indexing-status
  if (segments[0] === 'indexing-status' && method === 'GET') {
    const entries = service.indexingStatus()
    if (authMode === 'none') return entries
    const visible: typeof entries = []
    const baseAccess = new Map<string, boolean>()
    for (const entry of entries) {
      let baseOk = baseAccess.get(entry.baseId)
      if (baseOk === undefined) {
        baseOk = service.canAccessBase ? await service.canAccessBase(user, entry.baseId, searchSignal) : true
        baseAccess.set(entry.baseId, baseOk)
      }
      if (!baseOk) continue
      if (service.canAccessDocument && !await service.canAccessDocument(user, entry.docId, searchSignal)) continue
      visible.push(entry)
    }
    return visible
  }

  // /import-directory/:jobId (status) and /import-directory/:jobId/cancel
  if (segments[0] === 'import-directory' && (
    (segments.length === 2 && method === 'GET')
    || (segments.length === 3 && segments[2] === 'cancel' && method === 'POST')
  )) {
    const jobId = segments[1]!
    const job = service.directoryImportStatus(jobId)
    if (authMode !== 'none') {
      if (!job || (service.canAccessBase && !await service.canAccessBase(user, job.baseId, searchSignal))) {
        throw new NotFoundError(`import job not found: ${jobId}`)
      }
    }
    if (method === 'GET') {
      if (job && authMode !== 'none') {
        const fullBase = service.hasFullBaseAccess
          ? await service.hasFullBaseAccess(user, job.baseId, searchSignal)
          : true
        if (!fullBase) return { ...job, current: '', errors: [] }
        if (user?.permissions.includes('settings') !== true) return redactBackgroundJob(job)
      }
      return job
    }
    service.cancelDirectoryImport(jobId)
    return { cancelled: true }
  }

  // /reindex/:jobId (status) and /reindex/:jobId/cancel
  if (segments[0] === 'reindex' && (
    (segments.length === 2 && method === 'GET')
    || (segments.length === 3 && segments[2] === 'cancel' && method === 'POST')
  )) {
    const jobId = segments[1]!
    const job = service.reindexJobStatus(jobId)
    if (authMode !== 'none') {
      if (!job || (service.canAccessBase && !await service.canAccessBase(user, job.baseId, searchSignal))) {
        throw new NotFoundError(`reindex job not found: ${jobId}`)
      }
    }
    if (method === 'GET') {
      if (job && authMode !== 'none') {
        const fullBase = service.hasFullBaseAccess
          ? await service.hasFullBaseAccess(user, job.baseId, searchSignal)
          : true
        if (!fullBase) return { ...job, current: '', errors: [] }
        if (user?.permissions.includes('settings') !== true) return redactBackgroundJob(job)
      }
      return job
    }
    service.cancelReindexJob(jobId)
    return { cancelled: true }
  }

  // /bases
  if (segments[0] === 'bases') {
    if (segments.length === 1) {
      if (method === 'GET') {
        const list = authMode !== 'none' && service.listBasesFor
          ? await service.listBasesFor(user, undefined, searchSignal)
          : service.listBases()
        return authMode !== 'none' ? redactBasesForUser(list, user) : list
      }
      if (method === 'POST') {
        // Validate the two fields the service dereferences immediately: without
        // this, `{}` produced an internal `Cannot read properties of undefined`
        // TypeError reported as a 500 server fault.
        if (typeof body.name !== 'string' || body.name.trim() === '') {
          throw new InvalidRequestError('createBase requires a non-empty "name"')
        }
        validateBaseConfigInput(body.config, authMode, 'create')
        return service.createBase(body as unknown as CreateBaseRequest)
      }
      return undefined
    }
    const baseId = segments[1]
    if (segments.length === 4 && segments[2] === 'sharepoint') {
      if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal)) {
        throw new NotFoundError(`knowledge base not found: ${baseId}`)
      }
      if (segments[3] === 'status' && method === 'GET') {
        const status = service.sharePointStatus(baseId)
        if (authMode !== 'none' && user?.permissions.includes('settings') !== true) {
          return {
            ...status,
            ...(status.source !== undefined ? { source: redactSharePointSourceForUser(status.source) } : {}),
            ...(status.lastSync !== undefined ? { lastSync: redactSharePointSyncRun(status.lastSync) } : {}),
          }
        }
        return status
      }
      if (segments[3] === 'sync' && method === 'POST') return service.syncSharePointBase(baseId)
      return undefined
    }
    if (segments.length === 2) {
      if (method === 'PATCH' || method === 'DELETE') {
        if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal, true)) {
          throw new NotFoundError(`knowledge base not found: ${baseId}`)
        }
      }
      if (method === 'PATCH') {
        validateBaseConfigInput(body.config, authMode, 'patch')
        return service.renameBase(
          baseId,
          body as unknown as UpdateBaseRequest,
          authMode !== 'none' ? (user ?? null) : null,
          searchSignal,
        )
      }
      if (method === 'DELETE') {
        return service.deleteBase(baseId, authMode !== 'none' ? (user ?? null) : null, searchSignal).then(() => ({ deleted: true }))
      }
      return undefined
    }
    if (segments.length === 3) {
      const isRestore = segments[2] === 'restore' && method === 'POST'
      if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal, isRestore)) {
        throw new NotFoundError(`knowledge base not found: ${baseId}`)
      }
      if (segments[2] === 'stats' && method === 'GET') {
        return authMode !== 'none' && service.statsFor
          ? service.statsFor(user, baseId, searchSignal)
          : service.stats(baseId)
      }
      if (segments[2] === 'document-page' && method === 'GET') {
        const pageRequest = {
          parent: query.get('parent') ?? undefined, query: query.get('query') ?? '',
          page: strictIntQuery(query, 'page', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          size: strictIntQuery(query, 'size', 1, 100) ?? 100,
        }
        if (authMode !== 'none' && service.documentPageFor) {
          const page = await service.documentPageFor(user, baseId, pageRequest, searchSignal)
          if (user?.permissions.includes('settings') === true) return page
          return {
            ...page,
            documents: page.documents.map(redactDocumentSummary),
            context: page.context.map(redactDocumentSummary),
          }
        }
        return service.documentPage(baseId, pageRequest)
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') {
          throw new InvalidRequestError('mode must be reparse or rechunk')
        }
        const mode = body.mode as 'reparse' | 'rechunk' | undefined
        const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
        if (authMode !== 'none') {
          if (service.assertFullBaseAccess) await service.assertFullBaseAccess(user, baseId, searchSignal)
          if (!allowHostSource && mode === undefined && service.baseRequiresHostRescan?.(baseId, mode)) {
            throw new AuthError(403, 'forbidden', 'Your account lacks the "settings" permission')
          }
        }
        return service.startReindexBase(baseId, { ...(mode !== undefined ? { mode } : {}), ...(!allowHostSource ? { allowHostSource: false } : {}) })
      }
      if (segments[2] === 'files-batch' && method === 'POST') {
        const bodyRequest = body as Partial<AddFilesRequest>
        // A malformed body is a client mistake, not a missing endpoint: returning
        // `undefined` here fell through to the "no route" 404, which sends the
        // caller looking for the wrong problem.
        if (!Array.isArray(bodyRequest.files)) {
          throw new InvalidRequestError('files-batch requires a "files" array')
        }
        if (authMode !== 'none' && typeof bodyRequest.parentDirectoryId === 'string' && service.canAccessDocument) {
          if (!await service.canAccessDocument(user, bodyRequest.parentDirectoryId, searchSignal)) {
            throw new NotFoundError(`parent directory not found: ${bodyRequest.parentDirectoryId}`)
          }
        }
        return service.addFiles({
          baseId,
          files: bodyRequest.files
            .filter((file): file is AddFilesItem => typeof file === 'object' && file !== null && typeof (file as AddFilesItem).fileName === 'string')
            .map(file => ({
              fileName: file.fileName,
              ...(typeof file.mimeType === 'string' ? { mimeType: file.mimeType } : {}),
              ...(typeof file.contentBase64 === 'string' ? { contentBase64: file.contentBase64 } : {}),
            })),
          ...(bodyRequest.conflict === 'rename' || bodyRequest.conflict === 'replace' || bodyRequest.conflict === 'detect'
            ? { conflict: bodyRequest.conflict }
            : {}),
          ...(typeof bodyRequest.parentDirectoryId === 'string' ? { parentDirectoryId: bodyRequest.parentDirectoryId } : {}),
        }, authMode !== 'none' ? (user ?? null) : null, searchSignal)
      }
      if (segments[2] === 'restore' && method === 'POST') {
        const config = validateBaseConfigInput(body.config, authMode, 'restore')
        return service.restoreBase(
          baseId,
          typeof body.name === 'string' ? body.name : '',
          config,
          authMode !== 'none' ? (user ?? null) : null,
          searchSignal,
        )
      }
      if (segments[2] === 'import-directory' && method === 'POST') {
        return service.importDirectory({ baseId, path: typeof body.path === 'string' ? body.path : '' })
      }
      if (segments[2] === 'import-directory-tree' && method === 'POST') {
        return service.importDirectoryTree(baseId, typeof body.path === 'string' ? body.path : '')
      }
      if (segments[2] === 'import-path' && method === 'POST') {
        return service.importFromPath(baseId, typeof body.path === 'string' ? body.path : '')
      }
      if (segments[2] === 'source-path' && method === 'POST') {
        return service.setBaseSourcePath(
          baseId,
          typeof body.sourceId === 'string' ? body.sourceId : '',
          typeof body.path === 'string' ? body.path : '',
        )
      }
      if (segments[2] === 'directories' && method === 'POST') {
        const parentDirectoryId = typeof body.parentDirectoryId === 'string' ? body.parentDirectoryId : undefined
        if (authMode !== 'none' && parentDirectoryId !== undefined && service.canAccessDocument) {
          if (!await service.canAccessDocument(user, parentDirectoryId, searchSignal)) {
            throw new NotFoundError(`parent directory not found: ${parentDirectoryId}`)
          }
        }
        if (authMode !== 'none') service.assertStorageQuota?.(user, DOCUMENT_ROW_BYTES)
        const created = await service.createDirectory(
          baseId,
          typeof body.title === 'string' ? body.title : 'directory',
          parentDirectoryId,
        )
        return redactDocumentResponse(created as unknown as Record<string, unknown>, user, authMode)
      }
      if (segments[2] === 'documents') {
        if (method === 'POST') {
          const parentDirectoryId = typeof body.parentDirectoryId === 'string' ? body.parentDirectoryId : undefined
          if (authMode !== 'none' && parentDirectoryId !== undefined && service.canAccessDocument) {
            if (!await service.canAccessDocument(user, parentDirectoryId, searchSignal)) {
              throw new NotFoundError(`parent directory not found: ${parentDirectoryId}`)
            }
          }
          if (typeof body.url === 'string') {
            const added = await service.addUrlDocument({
              baseId,
              url: body.url,
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
            } satisfies ImportUrlRequest, searchSignal, authMode !== 'none' ? (user ?? null) : null)
            return redactDocumentResponse(added as unknown as Record<string, unknown>, user, authMode)
          }
          const request = body as Partial<AddTextDocumentRequest & AddFileDocumentRequest>
          if (typeof request.contentBase64 === 'string') {
            const conflict = body.conflict
            const added = await service.addFileDocument({
              baseId,
              fileName: typeof body.fileName === 'string' ? body.fileName : 'document',
              ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(conflict === 'keep' || conflict === 'replace' || conflict === 'rename' || conflict === 'detect'
                ? { conflict: conflict as 'keep' | 'replace' | 'rename' | 'detect' }
                : {}),
              ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
              contentBase64: request.contentBase64,
            }, authMode !== 'none' ? (user ?? null) : null, searchSignal)
            return redactDocumentResponse(added as unknown as Record<string, unknown>, user, authMode)
          }
          const added = await service.addTextDocument({
            baseId,
            title: typeof body.title === 'string' ? body.title : 'untitled',
            content: typeof body.content === 'string' ? body.content : '',
            ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
          }, authMode !== 'none' ? (user ?? null) : null)
          return redactDocumentResponse(added as unknown as Record<string, unknown>, user, authMode)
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
        if (authMode !== 'none') {
          if (service.canAccessDocument) {
            for (const id of ids) {
              if (!await service.canAccessDocument(user, id, searchSignal)) {
                throw new NotFoundError(`document not found: ${id}`)
              }
            }
          }
          if (service.assertSubtreeAccess) await service.assertSubtreeAccess(user, ids, searchSignal)
        }
        return service.deleteDocuments(ids, { recursive: body.recursive === true })
      }
      return undefined
    }
    if (segments.length === 2 && segments[1] === 'reindex' && method === 'POST') {
      const ids = readIds(body)
      if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') {
        throw new InvalidRequestError('mode must be reparse or rechunk')
      }
      const mode = body.mode as 'reparse' | 'rechunk' | undefined
      const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
      if (authMode !== 'none') {
        if (service.canAccessDocument) {
          for (const id of ids) {
            if (!await service.canAccessDocument(user, id, searchSignal)) {
              throw new NotFoundError(`document not found: ${id}`)
            }
          }
        }
        if (service.assertSubtreeAccess) await service.assertSubtreeAccess(user, ids, searchSignal)
        if (!allowHostSource && mode === undefined && service.documentRequiresHostRescan?.(ids, mode)) {
          throw new AuthError(403, 'forbidden', 'Your account lacks the "settings" permission')
        }
      }
      const result = await service.reindexDocuments(ids, { ...(mode !== undefined ? { mode } : {}), ...(!allowHostSource ? { allowHostSource: false } : {}) })
      if (authMode !== 'none') {
        const fullDetails = allowHostSource
          && (service.hasSubtreeAccess ? await service.hasSubtreeAccess(user, ids, searchSignal) : true)
        if (!fullDetails) return { ...result, items: [] }
      }
      return result
    }
    const documentId = segments[1]
    if (authMode !== 'none' && service.canAccessDocument) {
      if (!await service.canAccessDocument(user, documentId, searchSignal)) {
        throw new NotFoundError(`document not found: ${documentId}`)
      }
    }
    if (segments.length === 4 && segments[2] === 'artifacts' && method === 'GET') {
      const revision = query.get('revision')
      if (revision === null || revision === '') throw new InvalidRequestError('evidence revision is required')
      return { rawDownload: true, inline: true, ...await service.getEvidenceAsset(documentId, segments[3]!, revision) } satisfies RawDownload
    }
    if (segments.length === 2) {
      if (method === 'GET') {
        const rawTextLimit = readIntQuery(query, 'rawTextLimit')
        const includeChunks = query.get('includeChunks') !== 'false'
        const opts = {
          includeChunks,
          ...(rawTextLimit !== undefined ? { rawTextLimit } : {}),
        }
        const detail = authMode !== 'none' && service.getDocumentFor
          ? await service.getDocumentFor(user, documentId, opts, searchSignal)
          : service.getDocument(documentId, opts)
        if (authMode !== 'none' && detail) {
          let out = user?.permissions.includes('settings') === true ? detail : redactDocumentSummary(detail)
          if (out.lastDirectorySync?.error !== undefined) {
            const fullDetails = user?.permissions.includes('settings') === true
              && (service.hasSubtreeAccess ? await service.hasSubtreeAccess(user, [documentId], searchSignal) : true)
            if (!fullDetails) {
              out = { ...out, lastDirectorySync: redactDirectorySyncRun(out.lastDirectorySync) }
            }
          }
          return out
        }
        return detail
      }
      if (method === 'PATCH') {
        const renamed = await service.renameDocument(documentId, typeof body.title === 'string' ? body.title : '')
        const fullDetails = authMode === 'none' || (
          user?.permissions.includes('settings') === true
          && (service.hasSubtreeAccess ? await service.hasSubtreeAccess(user, [documentId], searchSignal) : true)
        )
        return redactDocumentResponse(renamed as unknown as Record<string, unknown>, user, authMode, fullDetails)
      }
      if (method === 'DELETE') {
        if (authMode !== 'none' && service.assertSubtreeAccess) {
          await service.assertSubtreeAccess(user, [documentId], searchSignal)
        }
        return service.deleteDocument(documentId, { recursive: query.get('recursive') === 'true' || body.recursive === true })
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
        // Every chunk carries its embedding vector (1024 floats by default, so
        // megabytes per document), and the panel's preview never reads it.
        // `includeEmbeddings=false` drops it from the payload; the default keeps
        // the historical shape for existing callers.
        const withEmbeddings = query.get('includeEmbeddings') !== 'false'
        return service.listChunks(documentId, readIntQuery(query, 'limit'), readIntQuery(query, 'offset'), withEmbeddings)
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') throw new InvalidRequestError('mode must be reparse or rechunk')
        const mode = body.mode as 'reparse' | 'rechunk' | undefined
        const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
        if (authMode !== 'none') {
          if (service.assertSubtreeAccess) await service.assertSubtreeAccess(user, [documentId], searchSignal)
          if (!allowHostSource && mode === undefined && service.documentRequiresHostRescan?.([documentId], mode)) {
            throw new AuthError(403, 'forbidden', 'Your account lacks the "settings" permission')
          }
        }
        const result = await service.reindexDocument(documentId, { mode, ...(!allowHostSource ? { allowHostSource: false } : {}) })
        const fullDetails = authMode === 'none' || (
          allowHostSource
          && (service.hasSubtreeAccess ? await service.hasSubtreeAccess(user, [documentId], searchSignal) : true)
        )
        const redacted = redactDocumentResponse(result as unknown as Record<string, unknown>, user, authMode, fullDetails)
        if (authMode !== 'none' && !fullDetails) return redactReindexDocumentExtras(redacted)
        return redacted
      }
      if (segments[2] === 'sync-settings' && method === 'PUT') {
        if (typeof body.intervalMinutes !== 'number' || ![0, 5, 15, 60].includes(body.intervalMinutes)) {
          throw new InvalidRequestError('intervalMinutes must be 0, 5, 15 or 60')
        }
        return service.setDirectorySyncInterval(documentId, body.intervalMinutes)
      }
      if (segments[2] === 'rescan') {
        if (method === 'GET') {
          const snapshot = service.getDirectoryRescan(documentId)
          if (authMode !== 'none') {
            const fullDetails = user?.permissions.includes('settings') === true
              && (service.hasSubtreeAccess ? await service.hasSubtreeAccess(user, [documentId], searchSignal) : true)
            if (!fullDetails) return redactDirectoryScanSnapshot(snapshot)
          }
          return snapshot
        }
        if (method === 'POST') {
          if (body.runId !== undefined && (typeof body.runId !== 'string' || body.runId.length === 0 || body.runId.length > 128)) {
            throw new InvalidRequestError('runId must be a non-empty string of at most 128 characters')
          }
          if (authMode !== 'none' && service.assertSubtreeAccess) {
            await service.assertSubtreeAccess(user, [documentId], searchSignal)
          }
          return service.startDirectoryRescan(documentId, body.runId as string | undefined)
        }
      }
      if (segments[2] === 'delete-impact' && method === 'GET') {
        if (authMode !== 'none' && service.assertSubtreeAccess) {
          await service.assertSubtreeAccess(user, [documentId], searchSignal)
        }
        return service.getDeleteImpact(documentId)
      }
      if (segments[2] === 'refresh' && method === 'POST') {
        const refreshed = await service.refreshUrlDocument(documentId, authMode !== 'none' ? (user ?? null) : undefined)
        return redactDocumentResponse(refreshed as unknown as Record<string, unknown>, user, authMode)
      }
      if (segments[2] === 'raw' && method === 'GET') {
        const raw = service.getRawFileFor
          ? await service.getRawFileFor(user, documentId, searchSignal)
          : await service.getRawFile(documentId)
        if (raw === undefined) return undefined
        // `?inline=1` serves the bytes for in-panel embedding (Cherry's file
        // preview); the default stays an attachment download.
        return { rawDownload: true, inline: query.get('inline') === '1', ...raw }
      }
    }
    return undefined
  }

  // /search
  if (segments[0] === 'search' && method === 'POST') {
    // `request.query.trim()` is the service's first statement; an absent query
    // used to surface as an internal TypeError reported as a 500.
    if (typeof body.query !== 'string' || body.query.trim() === '') {
      throw new InvalidRequestError('search requires a non-empty "query"')
    }
    searchStringList(body.baseIds, 'baseIds')
    searchStringList(body.queries, 'queries')
    if (body.baseId !== undefined && body.baseIds !== undefined) throw new InvalidRequestError('specify either baseId or baseIds')
    for (const name of ['mmr', 'groupByDocument', 'exactVector', 'semantic', 'adaptive', 'requireEvidence', 'multiHop']) {
      if (body[name] !== undefined && typeof body[name] !== 'boolean') throw new InvalidRequestError(`${name} must be a boolean`)
    }
    if (body.mode !== undefined && (typeof body.mode !== 'string' || !['auto', 'lexical', 'vector', 'hybrid'].includes(body.mode))) {
      throw new InvalidRequestError('invalid search mode')
    }
    if (body.topK !== undefined && !Number.isInteger(body.topK)) throw new InvalidRequestError('topK must be an integer')
    if (body.threshold !== undefined && !Number.isFinite(body.threshold)) throw new InvalidRequestError('threshold must be a number')
    if (body.query.length > 2000 || (body.queries as string[] | undefined)?.some(q => q.length > 2000)) {
      throw new InvalidRequestError('search queries must not exceed 2000 characters')
    }
    if (body.baseId !== undefined && typeof body.baseId !== 'string') throw new InvalidRequestError('baseId must be a string')
    if (body.filter !== undefined) {
      if (typeof body.filter !== 'object' || body.filter === null || Array.isArray(body.filter)) {
        throw new InvalidRequestError('filter must be an object')
      }
      const filter = body.filter as Record<string, unknown>
      if (filter.titleIncludes !== undefined && typeof filter.titleIncludes !== 'string') {
        throw new InvalidRequestError('filter.titleIncludes must be a string')
      }
      for (const name of ['updatedAfter', 'updatedBefore']) {
        if (filter[name] !== undefined && !Number.isFinite(filter[name])) throw new InvalidRequestError(`filter.${name} must be a number`)
      }
      for (const key of ['docIds', 'sourceTypes', 'excludeDocIds', 'titleExcludes']) searchStringList(filter[key], `filter.${key}`)
    }
    if (authMode !== 'none' && service.searchFor) {
      return service.searchFor(user, body as unknown as SearchRequest, { signal: searchSignal })
    }
    return service.search(body as unknown as SearchRequest, { signal: searchSignal })
  }

  return undefined
}

function authModeOf(service: KnowledgeService): AuthMode {
  return service.authMode ?? 'none'
}

/** Mask secrets on GET/PUT /knowledge/config so plaintext credentials are never
 *  echoed back over HTTP. `sharepointClientSecret` is always masked; all API
 *  keys are masked whenever opt-in authentication (`local` | `ad`) is enabled. */
export function maskConfigForHttp(
  config: KnowledgeConfig,
  authMode: AuthMode,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config }
  const pairs = authMode === 'none'
    ? ALL_SECRET_CONFIG_KEYS.filter(([key]) => key === 'sharepointClientSecret')
    : ALL_SECRET_CONFIG_KEYS
  for (const [key, flag] of pairs) {
    if (!(key in out)) continue
    const value = out[key]
    const present = typeof value === 'string' && value.length > 0
    out[key] = ''
    out[flag] = present
  }
  return out
}

/** Preserve saved secrets when the client omits a secret or echoes the mask sentinel. */
function sanitizeConfigWrite(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  const flags = new Set<string>(ALL_SECRET_CONFIG_KEYS.map(([, flag]) => flag))
  const secrets = new Set<string>(ALL_SECRET_CONFIG_KEYS.map(([key]) => key))
  for (const [key, value] of Object.entries(body)) {
    if (flags.has(key)) continue
    if (secrets.has(key) && (value === undefined || value === SECRET_MASK_SENTINEL)) continue
    next[key] = value
  }
  return next
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

function redactSharePointSyncRun(run: SharePointSyncRun): SharePointSyncRun {
  if (run.error === undefined) return run
  const { error: _err, ...rest } = run
  return rest
}

function redactSharePointSourceForUser(source: SharePointSource): SharePointSource {
  const { deltaToken: _dt, deltaLink: _dl, continuation: _c, reconciliation: _r, delegated: _dg, lastSync, ...safeSp } = source
  return {
    ...safeSp,
    ...(lastSync !== undefined ? { lastSync: redactSharePointSyncRun(lastSync) } : {}),
  }
}

function safePathLabel(value: string, fallback = ''): string {
  return value.split(/[\\/]/).filter(Boolean).pop() || fallback
}

function redactHostPathsInText(text: string): string {
  // Replace absolute Windows (C:\...) and POSIX (/dir/sub/file) paths with their basename.
  return text
    .replace(/[A-Za-z]:\\[^\s'",;)}\]]+/g, match => safePathLabel(match, 'file'))
    .replace(/(?:^|(?<=[\s'"(:]))\/(?:[^/\s'",;)}\]]+\/)+[^/\s'",;)}\]]+/g, match => safePathLabel(match, 'file'))
}

function redactBackgroundJob<T extends { current: string; errors: Array<{ file: string; error: string }> }>(job: T): T {
  return {
    ...job,
    current: job.current ? safePathLabel(job.current) : '',
    errors: job.errors.map(entry => ({
      file: entry.file ? safePathLabel(entry.file) : '',
      error: redactHostPathsInText(entry.error),
    })),
  }
}

function redactDocumentSummary<T extends { sourcePath?: string; bound?: boolean }>(doc: T): T {
  if (doc.sourcePath === undefined) return doc
  const { sourcePath: _sp, ...rest } = doc
  return { ...rest, bound: true } as T
}

function redactDocumentResponse<T extends Record<string, unknown>>(
  value: T,
  user: SessionUser | undefined,
  authMode: AuthMode,
  fullDetails = false,
): T {
  if (authMode === 'none') return value
  const isAdmin = user?.permissions.includes('settings') === true
  const out: Record<string, unknown> = {}
  const hasSourcePath = value.sourcePath !== undefined
  for (const [key, entry] of Object.entries(value)) {
    if (
      key === 'acl'
      || key === 'pendingSourceChildren'
      || key === 'relocationRoots'
      || key === 'graphPublicationPending'
      || key === 'quotaReservedBytes'
      || key === 'rawText'
      || key.startsWith('sharePoint')
    ) continue
    if (!isAdmin && key === 'sourcePath') continue
    if (!fullDetails && key === 'lastDirectorySync' && typeof entry === 'object' && entry !== null) {
      out[key] = redactDirectorySyncRun(entry as DirectorySyncRun)
      continue
    }
    out[key] = entry
  }
  if (!isAdmin && hasSourcePath) out.bound = true
  return out as T
}

function redactDirectoryScanProgress(scan: DirectoryScanProgress): DirectoryScanProgress {
  if (scan.lastPath === undefined) return scan
  const { lastPath: _lp, ...rest } = scan
  return rest
}

function redactDirectorySyncRun(run: DirectorySyncRun): DirectorySyncRun {
  if (run.error === undefined) return run
  const { error: _err, ...rest } = run
  return rest
}

function redactDirectoryScanSnapshot(snapshot: DirectoryScanSnapshot): DirectoryScanSnapshot {
  return {
    ...(snapshot.active !== undefined ? { active: redactDirectoryScanProgress(snapshot.active) } : {}),
    ...(snapshot.last !== undefined ? { last: redactDirectorySyncRun(snapshot.last) } : {}),
  }
}

function redactReindexDocumentExtras<T extends Record<string, unknown>>(value: T): T {
  let next: Record<string, unknown> = value
  if (next.sync !== undefined && typeof next.sync === 'object' && next.sync !== null) {
    const sync = next.sync as DirectorySyncResult
    next = { ...next, sync: { ...sync, items: [] } }
  }
  if (next.lastDirectorySync !== undefined && typeof next.lastDirectorySync === 'object' && next.lastDirectorySync !== null) {
    next = { ...next, lastDirectorySync: redactDirectorySyncRun(next.lastDirectorySync as DirectorySyncRun) }
  }
  return next as T
}

function redactBasesForUser(bases: BaseSummary[], user: SessionUser | undefined): BaseSummary[] {
  const isAdmin = user?.permissions.includes('settings') === true
  if (isAdmin) return bases
  return bases.map(base => {
    const next: BaseSummary = { ...base }
    if (base.config) {
      const cfg: Record<string, unknown> = { ...base.config }
      for (const secret of BASE_SECRET_KEYS) delete cfg[secret]
      for (const key of BASE_DISPLAY_URL_KEYS) {
        if (typeof cfg[key] === 'string') cfg[key] = displayUrl(cfg[key])
      }
      if (base.config.sharepoint) {
        cfg.sharepoint = redactSharePointSourceForUser(base.config.sharepoint)
      }
      if (base.config.smb) {
        const { localRoot: _lr, ...safeSmb } = base.config.smb
        cfg.smb = safeSmb
      }
      ;(next as { config?: BaseConfig }).config = cfg as BaseConfig
    }
    if (base.sourceInfo) {
      ;(next as { sourceInfo?: BaseSummary['sourceInfo'] }).sourceInfo = base.sourceInfo.map(item => {
        const safeItem = item.lastDirectorySync?.error !== undefined
          ? { ...item, lastDirectorySync: redactDirectorySyncRun(item.lastDirectorySync) }
          : item
        if (safeItem.sourcePath === undefined) return safeItem
        const { sourcePath, ...rest } = safeItem
        const safeText = safePathLabel(rest.text === sourcePath ? sourcePath : rest.text, rest.kind)
        return { ...rest, bound: true, text: safeText }
      })
    }
    return next
  })
}

function validateBaseConfigInput(
  raw: unknown,
  authMode: AuthMode,
  mode: 'create' | 'patch' | 'restore',
): BaseConfig | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidRequestError('config must be a JSON object')
  }
  const cfg = raw as Record<string, unknown>
  if (authMode !== 'none' && 'ownerId' in cfg) {
    throw new InvalidRequestError('base ownerId cannot be changed')
  }
  if ('sharepoint' in cfg) {
    const sp = cfg.sharepoint
    if (sp !== undefined && sp !== null && (typeof sp !== 'object' || Array.isArray(sp))) {
      throw new InvalidRequestError('config.sharepoint must be a JSON object')
    }
    if ((mode === 'create' || mode === 'restore') && sp && typeof sp === 'object' && 'delegated' in (sp as Record<string, unknown>)) {
      throw new InvalidRequestError('Create a delegated OneDrive base through the OneDrive connector.')
    }
  }
  return cfg as BaseConfig
}

async function withModelEndpoint<T>(
  raw: unknown,
  user: SessionUser | undefined,
  authMode: AuthMode,
  run: (endpoint: string) => T,
): Promise<Awaited<T>> {
  const label = 'baseUrl'
  if (raw === undefined || raw === null || raw === '') return await run('')
  if (typeof raw !== 'string') throw new InvalidRequestError('baseUrl must be a string')
  if (!raw.trim()) return await run('')
  let url: URL
  try { url = new URL(raw) } catch { throw new InvalidRequestError(`${label} must be an http(s) URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new InvalidRequestError(`${label} must be an http(s) URL`)
  if (url.username || url.password || url.search || url.hash || raw.includes('?') || raw.includes('#')) {
    throw new InvalidRequestError('baseUrl cannot contain userinfo, query, or fragment')
  }
  const privileged = authMode === 'none' || user?.permissions.includes('settings') === true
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
    return await withValidatedHost(
      url.toString(),
      addresses.map(entry => ({ address: entry.address, family: entry.family === 6 ? 6 as const : 4 as const })),
      () => run(url.toString()),
    )
  }
  return await run(url.toString())
}

function requiredPermission(method: string, segments: string[]): Permission | readonly Permission[] | undefined {
  const root = segments[0]
  if (root === 'admin') return 'policy'
  if (root === 'config' || root === 'processors' || root === 'sharepoint') return 'settings'
  if (root === 'import-directory') return ['sync', 'settings']
  if (root === 'reindex' || root === 'indexing-status') return 'sync'
  if (root === 'local-model-status') return method === 'GET' ? 'read' : 'models'
  if (root === 'local-models' && (segments[1] === 'cache-directory' || segments[1] === 'migrate')) {
    return 'settings'
  }
  if (root === 'local-models' && segments.length === 1 && method === 'GET') return ['models', 'settings']
  if (root === 'local-ollama' && segments[1] === 'tags' && method === 'GET') return ['models', 'settings']
  if (root === 'model-suggestions' && method === 'GET') return ['models', 'settings']
  if (root === 'probe-embedding-dimensions' && method === 'POST') return ['models', 'settings']
  if (root === 'local-models' || root === 'local-ocr' || root === 'local-ollama'
    || root === 'model-suggestions' || root === 'probe-embedding-dimensions') {
    return 'models'
  }
  if (root === 'onedrive') return 'read'
  if (root === 'search') return 'read'
  if (root === 'groups' || root === 'knowledge-toggle') return method === 'GET' ? 'read' : 'settings'
  if (root === 'bases') {
    if (segments.length === 1) return method === 'GET' ? 'read' : 'settings'
    if (segments.length === 2) return 'settings'
    if (segments[2] === 'sharepoint') return segments[3] === 'sync' ? 'sync' : 'read'
    if (segments[2] === 'restore' || segments[2] === 'import-directory'
      || segments[2] === 'import-directory-tree' || segments[2] === 'import-path'
      || segments[2] === 'source-path') {
      return 'settings'
    }
    if (method === 'GET') return 'read'
    return 'sync'
  }
  if (root === 'documents') {
    if (segments[2] === 'sync-settings') return 'settings'
    if (segments[2] === 'rescan') return method === 'GET' ? 'read' : 'settings'
    return method === 'GET' ? 'read' : 'sync'
  }
  return method === 'GET' ? 'read' : 'sync'
}

function bodyLimitFor(segments: string[]): number {
  const first = segments[0] ?? ''
  if (first === 'auth' || first === 'onedrive') return AUTH_BODY_BYTES
  if (first === 'bases' && (segments[2] === 'files-batch' || segments[2] === 'documents')) return UPLOAD_BODY_BYTES
  return JSON_BODY_BYTES
}

function normalizeIpAddress(address: string | undefined): string {
  const trimmed = (address ?? '').trim()
  if (isIP(trimmed) === 4) return trimmed
  if (trimmed.includes('%') || isIP(trimmed) !== 6) return ''
  return new SocketAddress({ address: trimmed, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/, '')
}

const LOOPBACK_KNOWLEDGE_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?$/i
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

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.entries(req.headers).some(
    ([name, value]) => value !== undefined && (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')),
  )
}

function requireTrustedKnowledgeRequest(req: IncomingMessage, peerAddress: string | undefined): void {
  if (hasForwardingHeaders(req)) {
    throw new AuthError(403, 'forbidden', 'Proxied knowledge requests require local or AD authentication')
  }
  if (req.socket !== undefined) {
    if (!isLoopbackAddress(peerAddress)) {
      throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests must come from this machine')
    }
    if (!isTrustedKnowledgeHost(req.headers.host)) {
      throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests require a loopback or configured trusted Host header')
    }
  } else if (req.headers.host !== undefined && !isTrustedKnowledgeHost(req.headers.host)) {
    throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests require a loopback or configured trusted Host header')
  }
}

function isAllowedKnowledgeOrigin(originHeader: string | string[], hostHeader: string | undefined): boolean {
  if (Array.isArray(originHeader)) return false
  const origin = originHeader.trim()
  const lowered = origin.toLowerCase()
  if (!origin || lowered === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin.toLowerCase() !== lowered) return false
  const host = hostHeader?.trim().toLowerCase()
  if (host && (lowered === `http://${host}` || lowered === `https://${host}`)) return true
  const publicOriginRaw = process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.trim()
  if (publicOriginRaw) {
    try {
      if (new URL(publicOriginRaw).origin.toLowerCase() === lowered) return true
    } catch { /* ignore malformed env */ }
  }
  return false
}

function requireSameOriginBrowserRequest(req: IncomingMessage): void {
  const rawFetchSite = req.headers['sec-fetch-site']
  if (rawFetchSite !== undefined) {
    const values = Array.isArray(rawFetchSite) ? rawFetchSite : [rawFetchSite]
    if (values.length !== 1 || !['same-origin', 'none'].includes(values[0]!.trim().toLowerCase())) {
      throw new AuthError(403, 'forbidden', 'Cross-site knowledge requests are not allowed')
    }
  }
  const origin = req.headers.origin
  if (origin !== undefined && !isAllowedKnowledgeOrigin(origin, req.headers.host)) {
    throw new AuthError(403, 'forbidden', 'Cross-origin knowledge requests are not allowed')
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.')
}

function isTrustedLoginProxy(remoteAddress: string | undefined): boolean {
  const remote = normalizeIpAddress(remoteAddress)
  if (!remote) return false
  const configured = process.env.DSH_KNOWLEDGE_TRUSTED_PROXIES?.trim()
  if (configured) {
    const allowed = configured.split(',').map(entry => normalizeIpAddress(entry)).filter(Boolean)
    return allowed.includes(remote)
  }
  return Boolean(process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.startsWith('https://')) && isLoopbackAddress(remote)
}

export function requestIsSecure(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true
  if (process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.startsWith('https://')) return true
  const peer = req.socket?.remoteAddress ?? ''
  if (!isLoopbackAddress(peer) && !isTrustedLoginProxy(peer)) return false
  const forwardedHeader = req.headers['x-forwarded-proto']
  const forwardedValue = Array.isArray(forwardedHeader) ? forwardedHeader[0] ?? '' : forwardedHeader ?? ''
  const forwarded = forwardedValue.split(',').at(-1)?.trim().toLowerCase()
  return forwarded === 'https'
}

export function loginPeerAddress(req: IncomingMessage): string {
  const remote = normalizeIpAddress(req.socket?.remoteAddress)
  if (!isTrustedLoginProxy(remote)) return remote
  const header = req.headers['x-forwarded-for']
  const raw = Array.isArray(header) ? header.join(',') : header ?? ''
  // Walk only the trusted suffix right-to-left; earlier hops can be client-supplied.
  for (const part of raw.split(',').reverse()) {
    const hop = normalizeIpAddress(part)
    if (!hop) return remote
    if (!isTrustedLoginProxy(hop)) return hop
  }
  return remote
}

async function handleAuth(
  service: KnowledgeService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  peerAddress?: string,
): Promise<void> {
  const action = segments[1]
  const mode = authModeOf(service)
  const chatReaders = splitChatReaderEnabled() && mode !== 'none'
  const secure = requestIsSecure(req)
  const setAuthCookies = (token: string, maxAgeSeconds: number) => {
    const main = sessionCookie(token, maxAgeSeconds, { secure })
    res.setHeader('set-cookie', chatReaders && service.auth
      ? [main, chatReaderCookie(service.auth, token, secure)]
      : main)
  }

  if (action === 'status' && method === 'GET' && segments.length === 2) {
    writeJson(res, 200, { ok: true, value: service.authStatus(req) })
    return
  }

  if (action === 'chat-reader' && method === 'POST' && segments.length === 2 && chatReaders && service.auth) {
    res.setHeader('set-cookie', chatReaderCookie(service.auth, tokenFromCookie(req.headers.cookie), secure))
    writeJson(res, 200, { ok: true, value: { issued: true } })
    return
  }

  if (action === 'login' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    const username = typeof body.username === 'string' ? body.username : ''
    // Capture any existing session cookie so account switches revoke the old
    // session and dispose its Kerberos ticket cache immediately upon login.
    const priorToken = tokenFromCookie(req.headers.cookie)
    const result = await service.login(username, password, loginPeerAddress(req))
    if (priorToken && priorToken !== result.token) {
      await service.logout(priorToken).catch(() => {})
    }
    setAuthCookies(result.token, result.maxAgeSeconds)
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
    setAuthCookies('', 0)
    writeJson(res, 200, { ok: true, value: { signedOut } })
    return
  }

  if (action === 'password' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    const bootstrap = service.authStatus(req).bootstrap
    if (bootstrap) {
      if (!isLoopbackAddress(peerAddress ?? req.socket?.remoteAddress)) {
        throw new AuthError(403, 'forbidden', 'first-run admin setup is only allowed from this machine')
      }
      if (hasForwardingHeaders(req)) {
        throw new AuthError(403, 'forbidden', 'first-run admin setup refuses proxied requests')
      }
    }
    const actor = service.auth.authenticate(req)
    const setupToken = typeof body.setupToken === 'string' ? body.setupToken : undefined
    await service.setAdminPassword(password, actor, setupToken)
    if (bootstrap) {
      const result = await service.login('', password, req.socket?.remoteAddress ?? '')
      setAuthCookies(result.token, result.maxAgeSeconds)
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
    setAuthCookies('', 0)
    writeJson(res, 200, { ok: true, value: service.authStatus(req) })
    return
  }

  if (action === 'policy' && method === 'GET' && segments.length === 2) {
    service.requirePermission(req, 'policy')
    writeJson(res, 200, { ok: true, value: service.auth.policySnapshot() })
    return
  }

  throw new AuthError(404, 'not_found', 'Unknown authentication route')
}

function searchStringList(value: unknown, name: string): void {
  if (optionalStringList(value, name) === null) throw new InvalidRequestError(`${name} must be an array of strings`)
}

function optionalStringList(value: unknown, name: string): string[] | null | undefined {
  if (value === undefined || value === null) return value
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new InvalidRequestError(`${name} must be an array of strings`)
  }
  return value
}

async function readJson(req: IncomingMessage, maxBytes = JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  const mediaType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType === '') return {}
  if (mediaType !== 'application/json') throw new InvalidRequestError('content type must be application/json')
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
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidRequestError('body must be a JSON object')
  }
  return body as Record<string, unknown>
}

async function readBody(req: IncomingMessage, maxBytes = JSON_BODY_BYTES): Promise<string> {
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
  const json = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
  res.end(json)
}

function readIds(body: Record<string, unknown>): string[] {
  return Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
}

function readIntQuery(query: URLSearchParams, key: string): number | undefined {
  const raw = query.get(key)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

function strictIntQuery(query: URLSearchParams, key: string, min: number, max: number): number | undefined {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  if (raw.trim() === '' || !Number.isInteger(value) || value < min || value > max) throw new InvalidRequestError(`invalid ${key}`)
  return value
}
