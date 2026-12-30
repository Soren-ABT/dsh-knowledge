import { setTimeout as delay } from 'node:timers/promises'
import { supportsDocument } from './parse.js'
import { readJsonResponse, readResponseBytes } from './response-body.js'
import { parseRetryAfterMs, SHAREPOINT_MAX_FILE_BYTES as MAX_FILE_BYTES } from './sharepoint.js'
import { oneDriveEndpoints, type OneDriveEndpoints } from './onedrive-endpoints.js'

const itemFields = 'id,name,eTag,file,folder,deleted,root,remoteItem,package,size,parentReference'
const maxItems = 250
const maxPages = 100
const maxDepth = 12

export class OneDriveError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export interface OneDriveFolder {
  readonly driveId: string
  readonly folderId: string
  readonly path: string
}

export interface OneDriveFile {
  readonly id: string
  readonly path: string
  readonly name: string
  readonly size: number
  readonly eTag: string
  readonly mimeType?: string
}

export interface DelegatedOneDriveReader {
  drive(signal: AbortSignal): Promise<{ id: string; kind: 'personal' | 'business'; account?: string }>
  folder(driveId: string, path: unknown, signal: AbortSignal): Promise<OneDriveFolder>
  scan(folder: OneDriveFolder, signal: AbortSignal): Promise<{ files: OneDriveFile[]; skipped: number }>
  verify(folder: OneDriveFolder, file: OneDriveFile, signal: AbortSignal): Promise<void>
  download(folder: OneDriveFolder, file: OneDriveFile, signal: AbortSignal): Promise<Uint8Array>
}

interface Item {
  id?: unknown
  name?: unknown
  eTag?: unknown
  file?: { mimeType?: unknown }
  folder?: unknown
  deleted?: unknown
  root?: unknown
  remoteItem?: unknown
  package?: unknown
  size?: unknown
  parentReference?: { driveId?: unknown; id?: unknown }
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && value !== '.' && value !== '..' && !/[\/\\:\u0000-\u001f\u007f]/u.test(value)
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && /^[A-Za-z0-9_.!~$-]+$/.test(value) && value !== '.' && value !== '..'
}

function segments(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 1024) throw new OneDriveError(400, 'Enter a OneDrive folder path.')
  const parts = value.trim().replace(/^\//, '').replace(/\/$/, '').split('/')
  if (parts.length > maxDepth || !parts.every(validName)) throw new OneDriveError(400, 'Enter a folder path below the root, such as Demo/Aster.')
  return parts
}

const encodePath = (parts: readonly string[]) => parts.map(part => encodeURIComponent(part)).join('/')
const isLocal = (item: Item) => !item.deleted && !item.remoteItem && !item.package

/** One access token, one Graph host, one explicitly confirmed directory. */
export class OneDriveGraph implements DelegatedOneDriveReader {
  constructor(
    private readonly token: () => string,
    private readonly transport: typeof fetch = (...args) => fetch(...args),
    private readonly endpoints: OneDriveEndpoints = oneDriveEndpoints()!,
  ) {}

  private async request(url: string, signal: AbortSignal, redirect: RequestRedirect = 'error'): Promise<Response> {
    const destination = new URL(url)
    if (destination.origin !== this.endpoints.origin || destination.username || destination.password) {
      throw new OneDriveError(502, 'Unexpected OneDrive request destination.')
    }
    const token = this.token()
    const get = () => this.transport(url, { headers: { authorization: `Bearer ${token}` }, redirect, signal })
    let response = await get()
    if (response.status === 429 || response.status === 503) {
      const waitMs = parseRetryAfterMs(response.headers.get('retry-after'), 1000)
      await response.body?.cancel().catch(() => {})
      if (waitMs === undefined || waitMs > 5_000) throw new OneDriveError(503, 'Microsoft Graph is busy. Try again shortly.')
      await delay(waitMs, undefined, { signal })
      response = await get()
    }
    if (!response.ok && !(redirect === 'manual' && response.status === 302)) {
      await response.body?.cancel().catch(() => {})
      const status = response.status
      throw new OneDriveError(status >= 500 || status === 429 ? 503 : status, status === 401
        ? 'Microsoft authorization expired. Reconnect OneDrive.'
        : status === 403 ? 'Microsoft did not authorize access to this OneDrive item.'
          : status === 404 ? 'The selected OneDrive item is no longer available.' : 'Microsoft Graph could not complete this OneDrive request.')
    }
    return response
  }

  private async json<T>(url: string, signal: AbortSignal): Promise<T> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    return readJsonResponse<T>(await this.request(url, deadline), 2 * 1024 * 1024, deadline)
  }

  async drive(signal: AbortSignal): Promise<{ id: string; kind: 'personal' | 'business'; account?: string }> {
    const data = await this.json<{ id?: unknown; driveType?: unknown; owner?: { user?: { displayName?: unknown } } }>(
      `${this.endpoints.graph}/me/drive?$select=id,driveType,owner`, signal)
    if (!validId(data.id) || (data.driveType !== 'personal' && data.driveType !== 'business')) {
      throw new OneDriveError(400, 'Microsoft did not return a personal or work/school OneDrive.')
    }
    const displayName = data.owner?.user?.displayName
    return { id: data.id, kind: data.driveType, ...(typeof displayName === 'string' && { account: displayName.slice(0, 160) }) }
  }

  async folder(driveId: string, path: unknown, signal: AbortSignal): Promise<OneDriveFolder> {
    const parts = segments(path)
    const root = `${this.endpoints.graph}/drives/${encodeURIComponent(driveId)}/root`
    const folderId = await this.checkPath(root, driveId, parts, undefined, signal)
    return { driveId, folderId, path: parts.join('/') }
  }

  private folderUrl(folder: OneDriveFolder): string {
    return `${this.endpoints.graph}/drives/${encodeURIComponent(folder.driveId)}/items/${encodeURIComponent(folder.folderId)}`
  }

  private async checkFolder(folder: OneDriveFolder, signal: AbortSignal) {
    const item = await this.json<Item>(`${this.folderUrl(folder)}?$select=${itemFields}`, signal)
    if (item.id !== folder.folderId || !item.folder || !isLocal(item) || item.root || item.parentReference?.driveId !== folder.driveId) {
      throw new OneDriveError(404, 'The confirmed OneDrive folder is no longer available.')
    }
  }

  private async checkPath(root: string, driveId: string, parts: readonly string[], parentId: string | undefined, signal: AbortSignal): Promise<string> {
    for (let index = 1; index <= parts.length; index++) {
      const item = await this.json<Item>(`${root}:/${encodePath(parts.slice(0, index))}?$select=${itemFields}`, signal)
      if (!validId(item.id) || !item.folder || !isLocal(item) || item.root || item.parentReference?.driveId !== driveId
        || (parentId !== undefined && item.parentReference.id !== parentId)) {
        throw new OneDriveError(409, 'A folder could not be verified inside OneDrive.')
      }
      parentId = item.id
    }
    if (!parentId) throw new OneDriveError(409, 'The OneDrive folder could not be verified.')
    return parentId
  }

  async scan(folder: OneDriveFolder, signal: AbortSignal) {
    await this.checkFolder(folder, signal)
    const files: OneDriveFile[] = []
    const seen = new Map<string, string>()
    const paths = new Map<string, string>()
    const pending = [{ id: folder.folderId, parts: [] as string[] }]
    let pages = 0, skipped = 0, entries = 0
    for (const { id, parts } of pending) {
      const base = this.folderUrl(folder)
      const children = parts.length ? `${base}:/${encodePath(parts)}:/children` : `${base}/children`
      const canonical = `${this.endpoints.graph}/drives/${encodeURIComponent(folder.driveId)}/items/${encodeURIComponent(id)}/children`
      const visited = new Set<string>()
      let next: string | undefined = `${children}?$select=${itemFields}&$top=100`
      while (next) {
        const url = new URL(next)
        const samePath = [children, canonical].some(candidate => decodeURIComponent(new URL(candidate).pathname) === decodeURIComponent(url.pathname))
        if (url.origin !== this.endpoints.origin || !samePath || url.username || url.password || url.hash || visited.has(url.href)
          || [...url.searchParams.keys()].some(key => !['$select', '$top', '$skiptoken', '$skip'].includes(key))
          || !['$skiptoken', '$skip'].some(key => url.searchParams.has(key)) && visited.size > 0) {
          throw new OneDriveError(502, 'Microsoft returned an unexpected OneDrive continuation.')
        }
        visited.add(url.href)
        if (++pages > maxPages) throw new OneDriveError(413, 'The OneDrive folder exceeds the demo page limit.')
        if (parts.length && await this.checkPath(base, folder.driveId, parts, folder.folderId, signal) !== id) {
          throw new OneDriveError(409, 'A OneDrive folder moved during sync. Try again.')
        }
        const page: { value?: Item[]; '@odata.nextLink'?: unknown } = await this.json(url.href, signal)
        if (!Array.isArray(page.value)) throw new OneDriveError(502, 'Microsoft returned an invalid OneDrive listing.')
        for (const item of page.value) {
          if (++entries > maxItems) throw new OneDriveError(413, 'The OneDrive folder exceeds the 250-item demo limit.')
          if (!item || typeof item !== 'object') throw new OneDriveError(502, 'Microsoft returned an invalid OneDrive item.')
          if (!isLocal(item)) { skipped++; continue }
          if (!validId(item.id) || !validName(item.name) || item.id === folder.folderId
            || item.parentReference?.id !== id || item.parentReference.driveId !== folder.driveId) {
            throw new OneDriveError(409, 'A OneDrive item could not be verified inside the confirmed folder.')
          }
          const childPath = [...parts, item.name]
          const path = childPath.join('/')
          const fingerprint = JSON.stringify([path, item.eTag, item.size, !!item.folder, item.file?.mimeType])
          if (seen.get(item.id) === fingerprint) continue
          if (seen.has(item.id) || paths.has(path.toLowerCase())) throw new OneDriveError(409, 'The OneDrive listing changed during sync. Try again.')
          seen.set(item.id, fingerprint)
          paths.set(path.toLowerCase(), item.id)
          if (item.folder && !item.file) {
            if (childPath.length >= maxDepth) throw new OneDriveError(413, 'The OneDrive folder exceeds the demo nesting limit.')
            pending.push({ id: item.id, parts: childPath })
          } else if (item.file && !item.folder && supportsDocument(item.name) && Number.isSafeInteger(item.size) && typeof item.size === 'number'
            && item.size > 0 && item.size <= MAX_FILE_BYTES && typeof item.eTag === 'string' && item.eTag.length > 0 && item.eTag.length <= 512) {
            files.push({ id: item.id, name: item.name, path, size: item.size, eTag: item.eTag,
              ...(typeof item.file.mimeType === 'string' && { mimeType: item.file.mimeType.slice(0, 255) }) })
          } else skipped++
        }
        const continuation = page['@odata.nextLink']
        if (continuation !== undefined && (typeof continuation !== 'string' || !continuation || continuation.length > 16_384)) {
          throw new OneDriveError(502, 'Microsoft returned an invalid OneDrive continuation.')
        }
        next = continuation
      }
    }
    await this.checkFolder(folder, signal)
    return { files, skipped }
  }

  private fileUrl(folder: OneDriveFolder, file: OneDriveFile) {
    const parts = file.path.split('/')
    if (parts.length > maxDepth || !parts.every(validName)) throw new OneDriveError(409, 'OneDrive path changed. Sync again.')
    return `${this.folderUrl(folder)}:/${encodePath(parts)}`
  }

  async verify(folder: OneDriveFolder, file: OneDriveFile, signal: AbortSignal) {
    const url = this.fileUrl(folder, file)
    await this.checkFolder(folder, signal)
    const parent = await this.checkPath(this.folderUrl(folder), folder.driveId, file.path.split('/').slice(0, -1), folder.folderId, signal)
    const item = await this.json<Item>(`${url}?$select=${itemFields}`, signal)
    if (item.id !== file.id || item.eTag !== file.eTag || item.name !== file.name || item.size !== file.size
      || !item.file || item.folder || !isLocal(item) || item.parentReference?.driveId !== folder.driveId || item.parentReference.id !== parent) {
      throw new OneDriveError(409, 'The OneDrive item changed. Sync again.')
    }
  }

  async download(folder: OneDriveFolder, file: OneDriveFile, signal: AbortSignal): Promise<Uint8Array> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    await this.verify(folder, file, deadline)
    let response = await this.request(`${this.fileUrl(folder, file)}:/content`, deadline, 'manual')
    if (response.status === 302) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      const url = location ? URL.parse(location) : null
      if (!url || !this.endpoints.acceptsDownload(url)) {
        throw new OneDriveError(502, 'Microsoft returned an unexpected OneDrive download host.')
      }
      // Graph's signed redirect is itself the credential. Never forward the bearer token.
      response = await this.transport(url.href, { redirect: 'error', signal: deadline })
    }
    if (response.status !== 200 || response.headers.has('content-range')) {
      await response.body?.cancel().catch(() => {})
      throw new OneDriveError(502, 'The OneDrive download could not be completed.')
    }
    const bytes = await readResponseBytes(response, file.size, deadline, () => new OneDriveError(409, 'The OneDrive download size changed.'), true)
    if (bytes.byteLength !== file.size) throw new OneDriveError(409, 'The OneDrive download size changed.')
    await this.verify(folder, file, deadline)
    return bytes
  }
}
