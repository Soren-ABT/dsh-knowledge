/** Bounded transport for optional document processors. Never retries mutations. */
import type { ProcessingGate } from './processing-gate.js'
import { readResponseBytes } from './response-body.js'
import { httpFetchPinned, withValidatedHost, resolveAllAddresses } from './net.js'
import { isBlockedUrlHost } from './url-document.js'

export class ProcessorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ProcessorError'
  }
}

// A proxy may have lost the upstream reply after the job was accepted.
// Only submission requests need this guard. Polls retain their own job ID.
export function checkSubmissionResponse(response: Response): void {
  const { status } = response
  if (status !== 408 && status !== 502 && status !== 503 && status !== 504 && status < 520) return
  void response.body?.cancel().catch(() => {})
  throw new ProcessorError('submission_unknown', `MinerU submission outcome is unknown (HTTP ${status}). Check the provider before reparsing.`)
}

export function processorUrl(value: string, base?: URL): URL {
  let url: URL
  try { url = new URL(value, base) } catch { throw new ProcessorError('invalid_config', 'Invalid MinerU HTTP service URL.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new ProcessorError('invalid_config', 'MinerU requires an HTTP(S) URL without embedded credentials or a fragment.')
  }
  return url
}

export function checkProcessingAbort(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Processing canceled.', 'AbortError')
}

export function processingBudget(timeoutMs: number, external?: AbortSignal, gate?: ProcessingGate): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const cancel = () => controller.abort(new DOMException('Processing canceled.', 'AbortError'))
  // Time parked by an operator is not part of a document's processing budget.
  let remaining = timeoutMs
  let started = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const update = (paused: boolean): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
      remaining -= performance.now() - started
    }
    if (paused || controller.signal.aborted) return
    started = performance.now()
    timer = setTimeout(() => controller.abort(new ProcessorError('timeout', 'MinerU processing exceeded its total time budget.')), Math.max(0, remaining))
    timer.unref?.()
  }
  const unsubscribe = gate?.onChange(update)
  external?.addEventListener('abort', cancel, { once: true })
  if (external?.aborted) cancel()
  update(gate?.paused ?? false)
  return { signal: controller.signal, dispose: () => {
    unsubscribe?.()
    clearTimeout(timer)
    external?.removeEventListener('abort', cancel)
  } }
}

export async function processingDelay(ms: number, signal: AbortSignal): Promise<void> {
  checkProcessingAbort(signal)
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function readProcessorBytes(response: Response, maximum: number, signal: AbortSignal): Promise<Uint8Array> {
  return readResponseBytes(response, maximum, signal,
    () => new ProcessorError('output_too_large', 'MinerU response exceeds the configured safety limit.'))
}

export interface ProcessorRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  headers?: Record<string, string>
  body?: Uint8Array | string
  maxBytes?: number
  allowRedirects?: boolean
  /** A transport failure cannot prove that this side effect did not occur. */
  ambiguousSubmission?: boolean
  missingJob?: boolean
}

export class ProcessorTransport {
  readonly base: URL
  constructor(apiUrl: string, private readonly apiKey: string | undefined, readonly signal: AbortSignal, private readonly gate?: ProcessingGate) {
    this.base = processorUrl(apiUrl.replace(/\/+$/, '') + '/')
    if (this.base.search) throw new ProcessorError('invalid_config', 'The MinerU service URL must not include a query.')
    if (apiKey && /[\r\n]/.test(apiKey)) throw new ProcessorError('invalid_config', 'Invalid MinerU authentication configuration.')
  }

  endpoint(path: string): URL { return processorUrl(path.replace(/^\//, ''), this.base) }

  async bytes(target: URL, options: ProcessorRequest = {}): Promise<Uint8Array> {
    if (this.gate && (!options.method || options.method === 'GET')) {
      return this.gate.run(undefined, this.signal, attempt =>
        new ProcessorTransport(this.base.href, this.apiKey, attempt).bytes(target, options))
    }
    // Never retry a mutation after a pause. Its response may contain the
    // only copy of the accepted job ID, which the caller must checkpoint.
    let url = target
    const originalOrigin = target.origin
    let approved: Awaited<ReturnType<typeof resolveAllAddresses>> | undefined
    for (let redirect = 0; redirect <= 4; redirect++) {
      await this.gate?.wait(undefined, this.signal)
      checkProcessingAbort(this.signal)
      const headers = new Headers(url.origin === originalOrigin ? options.headers : undefined)
      // Never propagate service credentials to a storage host, including another port.
      if (url.origin === this.base.origin && this.apiKey) headers.set('authorization', `Bearer ${this.apiKey}`)
      let response: Response
      try {
        if (url.origin !== this.base.origin && !approved) {
          if (isBlockedUrlHost(url.hostname)) throw new ProcessorError('invalid_response', 'Refused a private cross-origin destination.')
          approved = await resolveAllAddresses(url.hostname, isBlockedUrlHost)
        }
        const send = () => httpFetchPinned(url.toString(), {
          redirect: 'manual',
          method: options.method ?? 'GET',
          headers: Object.fromEntries(headers.entries()),
          body: options.body,
          signal: this.signal,
          retries: 0,
        })
        response = await (approved ? withValidatedHost(url.href, approved, send) : send())
      } catch (error) {
        // The deadline can expire after acceptance but before we get headers.
        if (options.ambiguousSubmission) throw new ProcessorError('submission_unknown', 'MinerU submission outcome is unknown; it was not retried automatically.')
        if (error instanceof ProcessorError) throw error
        checkProcessingAbort(this.signal)
        throw new ProcessorError('network_error', 'The MinerU service could not be reached.')
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (!options.allowRedirects || (options.method && options.method !== 'GET') || !location || redirect === 4) {
          throw new ProcessorError('invalid_response', 'Unexpected MinerU redirect.')
        }
        const next = processorUrl(location, url)
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new ProcessorError('invalid_response', 'Refused an insecure artifact redirect.')
        if (next.origin !== this.base.origin && next.origin !== url.origin) {
          // Cross-origin artifact redirects are allowed only from a public
          // service to a public address. A local MinerU service must keep its
          // replies on its own origin, or it becomes an SSRF pivot.
          if (isBlockedUrlHost(this.base.hostname)) throw new ProcessorError('invalid_response', 'Refused a cross-origin redirect from a local MinerU service.')
          if (isBlockedUrlHost(next.hostname)) throw new ProcessorError('invalid_response', 'Refused an artifact redirect to a private address.')
          await resolveAllAddresses(this.base.hostname, isBlockedUrlHost)
          approved = await resolveAllAddresses(next.hostname, isBlockedUrlHost)
        }
        if (next.origin === this.base.origin) approved = undefined
        url = next
        continue
      }
      if (options.ambiguousSubmission) checkSubmissionResponse(response)
      if (!response.ok) {
        await response.body?.cancel()
        const code = response.status === 404 && options.missingJob ? 'job_lost' :
          response.status === 401 || response.status === 403 ? 'authentication_error' : 'provider_error'
        throw new ProcessorError(code, code === 'job_lost' ? 'MinerU no longer knows this job. The service may have restarted; explicitly reparse to submit a replacement.' : `MinerU returned HTTP ${response.status}.`)
      }
      try { return await readProcessorBytes(response, options.maxBytes ?? 2 * 1024 * 1024, this.signal) }
      catch (error) {
        if (options.ambiguousSubmission) throw new ProcessorError('submission_unknown', 'The MinerU acknowledgement was incomplete.')
        checkProcessingAbort(this.signal)
        if (error instanceof ProcessorError) throw error
        throw new ProcessorError('network_error', 'The MinerU response body could not be read completely.')
      }
    }
    throw new ProcessorError('invalid_response', 'Too many artifact redirects.')
  }

  async json(path: string, options: ProcessorRequest = {}): Promise<Record<string, unknown>> {
    const bytes = await this.bytes(this.endpoint(path), options)
    try { return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) }
    catch { throw new ProcessorError(options.ambiguousSubmission ? 'submission_unknown' : 'invalid_response', 'MinerU returned an invalid JSON object.') }
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ProcessorError('invalid_response', 'MinerU returned an invalid object.')
  return value as Record<string, unknown>
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new ProcessorError('invalid_response', 'MinerU returned an invalid resource identifier.')
  return value
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128 || !value.every(v => typeof v === 'string' && v.length > 0 && v.length <= 100)) {
    throw new ProcessorError('invalid_response', 'MinerU returned an invalid capability list.')
  }
  return [...new Set(value as string[])]
}
