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

import { AsyncLocalStorage } from 'node:async_hooks'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from 'undici'
import { readResponseBytes } from './response-body.js'
import { isBlockedUrlHost } from './url-host.js'

let proxyApplied = false
let localAgent: Agent | undefined
let proxyOptions: { httpProxy: string; httpsProxy: string } | undefined

/** Test hook: replace the DNS resolution used by pinned fetches. */
let testResolver: AddressResolver | undefined
export function setAddressResolver(resolver: AddressResolver | undefined): void {
  testResolver = resolver
}

/**
 * Make every `fetch()` in the process honor HTTP_PROXY / HTTPS_PROXY /
 * NO_PROXY. Safe when no proxy is configured (direct connections, unchanged
 * behavior); idempotent. Must be called before any download starts.
 */
export function applyGlobalProxy(): void {
  if (proxyApplied) return
  proxyApplied = true
  const options = proxyEnvironment()
  if (!options.httpProxy && !options.httpsProxy) return
  try {
    setGlobalDispatcher(new EnvHttpProxyAgent(options))
    proxyOptions = options
  } catch {
    // A malformed proxy env must never break plugin load — fetch stays direct.
  }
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
  redirect?: 'follow' | 'manual' | 'error'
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
          : options.loopback ? { dispatcher: localAgent ??= new Agent() } : {}),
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

/** Normalize a URL hostname: IPv6 literals keep their brackets in URL.hostname. */
export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
}

function proxyEnvironment() {
  return {
    httpProxy: process.env.http_proxy ?? process.env.HTTP_PROXY ?? '',
    httpsProxy: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? '',
  }
}

export function isProxyConfigured(): boolean {
  const { httpProxy, httpsProxy } = proxyEnvironment()
  return Boolean(httpProxy || httpsProxy)
}

export function isProxyDispatcherInstalled(): boolean {
  return proxyOptions !== undefined
}

/** Caller-supplied resolver, injectable for rebinding tests. */
export type AddressResolver = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>

export async function resolveAllAddresses(
  hostname: string,
  blocked: (address: string) => boolean,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const host = normalizeHostname(hostname)
  const addresses = testResolver ? await testResolver(host) : await lookup(host, { all: true, verbatim: true })
  if (addresses.length === 0) throw new Error(`host does not resolve: ${host}`)
  if (addresses.some(entry => blocked(entry.address))) {
    throw new Error(`host resolves to a private address: ${hostname}`)
  }
  return addresses.map(entry => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }))
}

type ResolvedAddress = { address: string; family: 4 | 6 }
const approvedHost = new AsyncLocalStorage<{ origin: string; target: ResolvedAddress }>()

/** Retain the specific address approved for this operation, including async retries. */
export function withValidatedHost<T>(url: string, addresses: readonly ResolvedAddress[], run: () => T): T {
  if (!addresses.length) throw new Error('No approved address')
  return approvedHost.run({ origin: new URL(url).origin, target: { ...addresses[0]! } }, run)
}

interface PinnedOptions extends HttpFetchOptions {
  resolve?: AddressResolver
  /** Restricted to operator-configured service origins, never public downloads. */
  allowPrivateProvider?: boolean
}

/** Fetch through an address pinned before the request to prevent DNS rebinding. */
export async function httpFetchPinned(
  url: string,
  options: PinnedOptions = {},
): Promise<Response> {
  const parsed = new URL(url)
  const host = normalizeHostname(parsed.hostname)
  const { resolve, allowPrivateProvider, ...rest } = options
  const approved = approvedHost.getStore()
  const previouslyChecked = approved?.origin === parsed.origin
  let targets: ResolvedAddress[]
  if (previouslyChecked) {
    targets = [approved.target]
  } else {
    const family = isIP(host)
    if (!allowPrivateProvider && isBlockedUrlHost(host)) throw new Error('Private address not allowed: ' + host)
    if (family === 4 || family === 6) targets = [{ address: host, family }]
    else targets = resolve ? await resolve(host) : await resolveAllAddresses(host, () => false)
  }
  if (!targets.length || targets.some(entry => isIP(entry.address) !== entry.family)) throw new Error('Invalid address for ' + host)
  if (!previouslyChecked && !allowPrivateProvider && targets.some(entry => isBlockedUrlHost(entry.address))) {
    throw new Error('Host resolves to a private address: ' + host)
  }
  const { address, family } = targets[0]!
  return httpFetch(url, {
    ...rest,
    dispatcher: pinnedDispatcher(address, family, previouslyChecked || !allowPrivateProvider),
    redirect: options.redirect === 'manual' ? 'manual' : 'error',
  })
}

const pinnedDispatchers = new Map<string, Dispatcher>()
function pinnedDispatcher(address: string, family: 4 | 6, direct = false): Dispatcher {
  const key = [address, family, direct || !proxyOptions ? 'direct' : 'proxy'].join('/')
  const existing = pinnedDispatchers.get(key)
  if (existing !== undefined) return existing
  const created = proxyOptions && !direct
    ? new EnvHttpProxyAgent({ ...proxyOptions, connect: pinnedLookup(address, family) })
    : pinAddress(address, family)
  pinnedDispatchers.set(key, created)
  while (pinnedDispatchers.size > 32) {
    const oldest = pinnedDispatchers.keys().next().value
    if (oldest === undefined) break
    const agent = pinnedDispatchers.get(oldest)
    pinnedDispatchers.delete(oldest)
    void agent?.close().catch(() => {})
  }
  return created
}

/** Pinned fetch that rejects a redirect instead of following it. */
export async function httpFetchPinnedNoRedirect(
  url: string,
  options: PinnedOptions = {},
): Promise<Response> {
  const response = await httpFetchPinned(url, { ...options, redirect: 'manual' })
  if (response.status >= 300 && response.status < 400) {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined)
    throw new Error(`model endpoint returned a redirect (HTTP ${response.status}); redirects are not followed`)
  }
  return response
}

/** Read a bounded error body so a hostile endpoint cannot exhaust memory. */
export async function errorBodyText(response: Response, maximum = 512): Promise<string> {
  try {
    const signal = AbortSignal.timeout(5_000)
    const bytes = await readResponseBytes(response, maximum, signal, () => new Error('response body too large'))
    return new TextDecoder().decode(bytes).slice(0, maximum)
  } catch {
    await response.body?.cancel().catch(() => undefined)
    return ''
  }
}

/** An undici agent whose DNS lookup always returns one resolved address. */
export function pinAddress(address: string, family: 4 | 6): Dispatcher {
  return new Agent({ connect: pinnedLookup(address, family) })
}

function pinnedLookup(address: string, family: 4 | 6) {
  return {
    lookup: ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
      if (typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true) {
        callback(null, [{ address, family }])
      } else {
        callback(null, address, family)
      }
    }) as never,
  }
}
