/**
 * Shared HTTP helpers. Node's built-in fetch (undici) ignores HTTP_PROXY /
 * HTTPS_PROXY / NO_PROXY — the reason a browser can reach a site while a
 * plugin request dies with a bare "fetch failed". Host requests select a
 * dispatcher per request, including Transformers.js downloads.
 * @module dsh-knowledge/knowledge/net
 */

import { Agent, EnvHttpProxyAgent } from 'undici'
import { streamHubFile } from './hf-transfer.js'

let proxyAgent: EnvHttpProxyAgent | undefined
let localAgent: Agent | undefined

/**
 * Host code must leave other plugins' global networking settings alone.
 * A local model mirror or loopback API never needs a remote proxy.
 */
export function requestDispatcher(url: string | URL): { dispatcher?: import('undici').Dispatcher } {
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(String(url))) {
    return { dispatcher: localAgent ??= new Agent() }
  }
  const env = process.env
  if (![env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY].some(value => value?.trim())) return {}
  try {
    return { dispatcher: proxyAgent ??= new EnvHttpProxyAgent() }
  } catch {
    return {}
  }
}

/** Install on the isolated Transformers.js instance, never on globalThis. */
export function fetchModelFile(url: string | URL, options: RequestInit = {}): Promise<Response> {
  if ((!options.method || options.method === 'GET') && !new Headers(options.headers).has('range')) {
    return streamHubFile(options, (headers, signal) => fetch(url, { ...options, ...requestDispatcher(url), headers, signal }))
  }
  return fetch(url, { ...options, ...requestDispatcher(url) })
}

export interface HttpFetchOptions {
  /** Keep explicitly loopback embedding calls off global proxy dispatchers. */
  loopback?: boolean
  /** Override the process-wide proxy for explicitly local transports. */
  dispatcher?: import('undici').Dispatcher
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
  /** Per-attempt timeout in milliseconds. */
  timeoutMs?: number
  /**
   * Absolute wall-clock deadline shared by every attempt. When present, an
   * individual attempt receives the smaller of `timeoutMs` and the remaining
   * deadline budget, so retries can never multiply a caller's total budget.
   */
  deadlineAt?: number
  /** Extra retries after the first failed attempt (default 1). */
  retries?: number
  /** Recheck authorization before reusing a body after a failed attempt. */
  retryAllowed?: () => boolean
  /** Redirect policy (default: follow, like fetch). SSRF guards pass 'manual'. */
  redirect?: 'follow' | 'manual'
  /** External abort (e.g. a delete cancelling an in-flight paid request). */
  signal?: AbortSignal
}

/** Fetch through the configured dispatcher with timeout + one retry. */
export async function httpFetch(url: string, options: HttpFetchOptions = {}): Promise<Response> {
  const { method, headers, body, redirect, signal } = options
  const timeoutMs = positiveDuration(options.timeoutMs, 30000)
  const retries = nonNegativeInteger(options.retries, 1)
  const deadlineAt = options.deadlineAt !== undefined && Number.isFinite(options.deadlineAt)
    ? options.deadlineAt
    : undefined
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    throwIfAborted(signal)
    if (attempt > 0 && options.retryAllowed && !options.retryAllowed()) break
    const remainingMs = deadlineAt !== undefined ? Math.ceil(deadlineAt - Date.now()) : timeoutMs
    if (remainingMs <= 0) {
      lastError = new DOMException('The operation timed out', 'TimeoutError')
      break
    }
    const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs))
    try {
      return await fetch(url, {
        method,
        ...(options.dispatcher ? { dispatcher: options.dispatcher }
          : options.loopback ? { dispatcher: localAgent ??= new Agent() } : requestDispatcher(url)),
        headers,
        body: body as BodyInit,
        signal: signal !== undefined
          ? AbortSignal.any([signal, AbortSignal.timeout(attemptTimeoutMs)])
          : AbortSignal.timeout(attemptTimeoutMs),
        ...(redirect !== undefined ? { redirect } : {}),
      })
    } catch (error) {
      // An owner-initiated cancellation is terminal. In particular, never
      // retry paid/provider requests after their caller has gone away.
      throwIfAborted(signal)
      lastError = error
    }
  }
  throw new Error(`network request failed: ${describeNetworkError(lastError)}`)
}

function positiveDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.trunc(value))
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback
  return Math.trunc(value)
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  if (signal.reason instanceof Error) throw signal.reason
  throw new DOMException('The operation was aborted', 'AbortError')
}

/** A human-readable cause chain for a fetch/undici error. */
export function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError'
  const cause = (error as { cause?: unknown }).cause
  if (cause !== undefined) {
    const causeText = cause instanceof Error ? cause.message : String(cause)
    return timedOut ? `timeout (${causeText})` : `${error.message} (${causeText})`
  }
  return timedOut ? 'timeout' : error.message
}

/** Guidance appended to network failures surfaced in the panel. */
export const NETWORK_HINT = '若无法访问 huggingface.co：在「本地模型」页面设置镜像站（如 https://hf-mirror.com），或配置 HTTP(S)_PROXY 代理后重启服务。'
