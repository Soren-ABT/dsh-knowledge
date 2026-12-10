/**
 * Shared HTTP helpers. Node's built-in fetch (undici) ignores HTTP_PROXY /
 * HTTPS_PROXY / NO_PROXY — the reason a browser can reach a site while a
 * plugin request dies with a bare "fetch failed". `applyGlobalProxy` routes
 * EVERY global fetch in the process (including transformers.js model
 * downloads, which call the bare global fetch) through undici's
 * EnvHttpProxyAgent when a proxy is configured, and `httpFetch` adds a
 * timeout, one retry, and the real error cause chain.
 * @module dsh-knowledge/knowledge/net
 */

import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'

let proxyApplied = false

/**
 * Make every `fetch()` in the process honor HTTP_PROXY / HTTPS_PROXY /
 * NO_PROXY. Safe when no proxy is configured (direct connections, unchanged
 * behavior); idempotent. Must be called before any download starts.
 */
export function applyGlobalProxy(): void {
  if (proxyApplied) return
  proxyApplied = true
  const proxy = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY
  if (proxy === undefined || proxy.trim() === '') return
  try {
    setGlobalDispatcher(new EnvHttpProxyAgent())
  } catch {
    // A malformed proxy env must never break plugin load — fetch stays direct.
  }
}

export interface HttpFetchOptions {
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
  /** Redirect policy (default: follow, like fetch). SSRF guards pass 'manual'. */
  redirect?: 'follow' | 'manual'
  /** External abort (e.g. a delete cancelling an in-flight paid request). */
  signal?: AbortSignal
}

/** fetch through the global (proxy-aware) dispatcher with timeout + one retry. */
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
    const remainingMs = deadlineAt !== undefined ? Math.ceil(deadlineAt - Date.now()) : timeoutMs
    if (remainingMs <= 0) {
      lastError = new DOMException('The operation timed out', 'TimeoutError')
      break
    }
    const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs))
    try {
      return await fetch(url, {
        method,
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

/**
 * Fetch a model-management endpoint without following redirects. A redirect
 * from a caller-supplied endpoint can land on a private address after the URL
 * check, so the request stops at the 3xx and reports it instead.
 */
export async function httpFetchNoRedirect(url: string, options: HttpFetchOptions = {}): Promise<Response> {
  const response = await httpFetch(url, { ...options, redirect: 'manual' })
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined)
    throw new Error(`model endpoint returned a redirect (HTTP ${response.status}); redirects are not followed`)
  }
  return response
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
