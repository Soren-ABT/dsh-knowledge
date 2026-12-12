/**
 * Remote document processor — MinerU (Cherry's `mineru` file processor).
 * Used for scanned / complex-layout PDFs when configured: the file is
 * uploaded to the MinerU API (batch task → PUT upload → poll → download the
 * result zip), and the extracted Markdown replaces the local parse output.
 * Only definitive provider failures allow automatic fallback.
 *
 * API shape mirrors Cherry's `processors/mineru/*` (file-urls/batch +
 * extract-results/batch + zip download).
 * @module dsh-knowledge/knowledge/mineru
 */

import { checkSubmissionResponse, processingBudget, processingDelay, ProcessorError } from './processor-transport.js'
import type { ProcessingScope } from './processing-gate.js'
import JSZip from 'jszip'
import { httpFetchPinned, httpFetchPinnedNoRedirect, errorBodyText, resolveAllAddresses, withValidatedHost, normalizeHostname, providerEndpoint } from './net.js'
import { isBlockedUrlHost } from './url-document.js'
import { readResponseBytes } from './response-body.js'
import { readZipEntryText } from './parse.js'

export interface MineruSettings {
  apiKey: string
  apiHost: string
}

const POLL_INTERVAL_MS = 5000
const EXTRACT_TIMEOUT_MS = 30 * 60_000
const MAX_RESULT_BYTES = 64 * 1024 * 1024

/**
 * Validate a URL that came back in a processor response, before fetching it.
 * A signed storage URL is still attacker-controlled data: reject non-http(s),
 * embedded credentials, blocked literal hosts, and names resolving to a
 * private address. Pin the validated addresses so DNS cannot rebind.
 */
async function safeProcessorUrl(raw: string, label: string, allowPrivate: boolean) {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error(`mineru returned an invalid ${label}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`mineru returned a non-http ${label}`)
  if (url.username !== '' || url.password !== '') throw new Error(`mineru returned a ${label} with embedded credentials`)
  // A self-hosted MinerU is configured with a private address and legitimately
  // returns upload/artifact URLs on the same private network. A public service
  // must never redirect the server into one.
  if (!allowPrivate && isBlockedUrlHost(normalizeHostname(url.hostname))) {
    throw new Error(`mineru returned a ${label} pointing at a private address`)
  }
  const addresses = await resolveAllAddresses(url.hostname, allowPrivate ? () => false : isBlockedUrlHost)
  return { url: url.toString(), addresses }
}

interface MineruEnvelope<T> {
  code: number
  data: T
  msg?: string
}

interface BatchData {
  batch_id: string
  file_urls: string[]
  headers?: Array<Record<string, string>>
}

interface ExtractFileResult {
  state: 'done' | 'waiting-file' | 'pending' | 'running' | 'failed' | 'converting'
  err_msg?: string
  full_zip_url?: string
}

async function apiJson<T>(
  url: string,
  settings: MineruSettings,
  init?: { method?: string; body?: string; signal?: AbortSignal },
): Promise<MineruEnvelope<T>> {
  const response = await httpFetchPinned(url, {
    method: init?.method ?? 'GET',
    ...(init?.method === 'POST' ? { retries: 0 } : {}),
    headers: {
      authorization: `Bearer ${settings.apiKey}`,
      accept: '*/*',
      ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init?.body,
    timeoutMs: 60000,
    redirect: 'manual',
    ...(init?.signal !== undefined ? { signal: init.signal } : {}),
  }).catch(error => {
    init?.signal?.throwIfAborted()
    if (init?.method === 'POST') throw Object.assign(new Error('MinerU batch submission outcome unknown'), { code: 'submission_unknown' })
    throw error
  })
  if (init?.method === 'POST') checkSubmissionResponse(response)
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`mineru request refused a redirect: HTTP ${response.status}`)
  }
  if (!response.ok) {
    throw new Error(`mineru request failed: HTTP ${response.status} ${await errorBodyText(response)}`)
  }
  const bodySignal = init?.signal === undefined ? AbortSignal.timeout(60_000) : AbortSignal.any([init.signal, AbortSignal.timeout(60_000)])
  try {
    const body = await readResponseBytes(response, 8 * 1024 * 1024, bodySignal, () => new Error('mineru response body too large'))
    return JSON.parse(Buffer.from(body).toString('utf8')) as MineruEnvelope<T>
  } catch (error) {
    init?.signal?.throwIfAborted()
    if (init?.method === 'POST') throw Object.assign(new Error('MinerU batch response incomplete'), { code: 'submission_unknown' })
    throw error
  }
}

/**
 * Extract a PDF's text through the MinerU API. Returns the Markdown text;
 * throws on API/processing failure so the caller can fall back to local.
 * An external `signal` (e.g. the document was deleted) aborts the polling
 * loop and in-flight requests. Remote processing may still continue.
 */
export async function extractPdfWithMineru(
  bytes: Uint8Array,
  fileName: string,
  settings: MineruSettings,
  scope: ProcessingScope = {},
): Promise<string> {
  const { signal, gate, baseId } = scope
  const host = settings.apiHost.trim() === '' ? 'https://mineru.net' : settings.apiHost.trim()
  // A self-hosted MinerU can be configured by DNS name (mineru.internal) that
  // resolves to a private address. Resolve once so its signed upload/result
  // URLs are treated as the same private deployment.
  const hostname = normalizeHostname(new URL(host).hostname)
  let hostPrivate = isBlockedUrlHost(hostname)
  if (!hostPrivate && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) && !hostname.includes(':')) {
    try {
      const addresses = await resolveAllAddresses(hostname, () => false)
      hostPrivate = addresses.length > 0 && addresses.every(entry => isBlockedUrlHost(entry.address))
    } catch {
      hostPrivate = false
    }
  }

  // 1. Create the batch task and get a signed upload URL.
  await gate?.wait(baseId, signal)
  const batch = await apiJson<BatchData>(providerEndpoint(host, 'api/v4/file-urls/batch'), settings, {
    method: 'POST',
    body: JSON.stringify({
      files: [{ name: fileName, data_id: 'dsh-knowledge' }],
    }),
    ...(signal !== undefined ? { signal } : {}),
  })
  if (Number.isInteger(batch?.code) && batch.code !== 0) throw new Error('MinerU rejected the batch request')
  // A successful HTTP response without a usable acknowledgement cannot
  // establish whether the provider created the job.
  const uploadUrl = Array.isArray(batch?.data?.file_urls) ? batch.data.file_urls[0] : undefined
  if (batch?.code !== 0 || typeof batch.data?.batch_id !== 'string' || !batch.data.batch_id.trim()
    || typeof uploadUrl !== 'string' || !uploadUrl.trim()) {
    throw Object.assign(new Error('MinerU batch acknowledgement is incomplete'), { code: 'submission_unknown' })
  }
  try {
    return await collectBatch(host, hostPrivate, settings, batch.data, uploadUrl, bytes, scope)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof ProcessorError && error.code === 'processing_failed') throw error
    // There is no resumable cloud job ID in the local artifact. A dropped PUT,
    // poll or download must leave the source receipt intact for the next scan.
    throw new ProcessorError('submission_unknown', 'Check the existing MinerU batch before explicitly reparsing.')
  }
}

async function collectBatch(
  host: string, hostPrivate: boolean, settings: MineruSettings, batch: BatchData,
  uploadUrl: string, bytes: Uint8Array, { signal, gate, baseId }: ProcessingScope,
): Promise<string> {
  const safeUploadUrl = await safeProcessorUrl(uploadUrl, 'upload URL', hostPrivate)

  // 2. PUT the file bytes to the signed URL.
  await gate?.wait(baseId, signal)
  const upload = await withValidatedHost(safeUploadUrl.url, safeUploadUrl.addresses, () => httpFetchPinnedNoRedirect(safeUploadUrl.url, {
    method: 'PUT',
    headers: batch.headers?.[0],
    body: bytes,
    timeoutMs: 120000,
    ...(signal !== undefined ? { signal } : {}),
  }))
  if (!upload.ok) throw new Error(`mineru upload failed: HTTP ${upload.status}`)

  // 3. Poll the batch result until the file is done (or failed).
  const budget = processingBudget(EXTRACT_TIMEOUT_MS, signal, gate)
  const poll = (attempt: AbortSignal) => apiJson<{ extract_result?: ExtractFileResult[] }>(
    providerEndpoint(host, `api/v4/extract-results/batch/${encodeURIComponent(batch.batch_id)}`), settings, { signal: attempt },
  )
  try {
    for (;;) {
      await processingDelay(POLL_INTERVAL_MS, budget.signal)
      const result = gate ? await gate.run(baseId, budget.signal, poll) : await poll(budget.signal)
      if (result.code !== 0) throw new Error(`mineru poll failed: ${result.msg ?? 'non-zero code'}`)
      const fileResult = result.data.extract_result?.[0]
      if (fileResult === undefined) continue
      if (fileResult.state === 'failed') {
        throw new ProcessorError('processing_failed', 'MinerU reported that extraction failed.')
      }
      if (fileResult.state === 'done') {
        if (!fileResult.full_zip_url) throw new Error('mineru extract done without a result zip')
        // 4. Download the zip and pull the Markdown out of it.
        const safeZipUrl = await safeProcessorUrl(fileResult.full_zip_url, 'result URL', hostPrivate)
        const download = async (signal: AbortSignal) => {
          const zipResponse = await withValidatedHost(safeZipUrl.url, safeZipUrl.addresses, () => httpFetchPinnedNoRedirect(safeZipUrl.url, {
            timeoutMs: 120000,
            ...(signal !== undefined ? { signal } : {}),
          }))
          if (!zipResponse.ok) throw new Error(`mineru result download failed: HTTP ${zipResponse.status}`)
          return readResponseBytes(
            zipResponse,
            MAX_RESULT_BYTES,
            signal,
            () => new Error('mineru result archive exceeds the 64 MiB limit'),
          )
        }
        const zipBytes = gate ? await gate.run(baseId, budget.signal, download) : await download(budget.signal)
        // Only local parsing may repeat. Retain the downloaded archive so
        // resume never submits, polls or downloads this job a second time.
        const parse = async (attempt: AbortSignal) => {
          const zip = await JSZip.loadAsync(zipBytes)
          const markdownEntry = Object.values(zip.files).find(
            entry => !entry.dir && /\.md$/i.test(entry.name) && !entry.name.includes('__assets__'),
          )
          if (markdownEntry === undefined) throw new Error('mineru result zip contains no markdown')
          attempt.throwIfAborted()
          const markdown = await readZipEntryText(markdownEntry)
          if (markdown.trim().length === 0) throw new Error('mineru returned empty markdown')
          return markdown
        }
        return await (gate ? gate.parse(baseId, budget.signal, parse) : parse(budget.signal))
      }
    }
  } finally { budget.dispose() }
}
