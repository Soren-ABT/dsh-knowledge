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
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'
import type { Dispatcher } from 'undici'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { readResponseBytes } from './response-body.js'

// Append to the API path without rewriting tenant or version parameters.
export function providerEndpoint(base: string, operation: string): string {
  const url = new URL(base)
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + operation
  return url.href
}

let proxyApplied = false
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
  redirect?: 'follow' | 'manual' | 'error'
  /** External abort (e.g. a delete cancelling an in-flight paid request). */
  signal?: AbortSignal
  /** Validate current permission to send the body, after DNS and before each attempt. */
  beforeSend?: () => void | Promise<void>
  /** Pin the transport (URL imports resolve every address before connecting). */
  dispatcher?: Dispatcher
}

const sourceChecks = new AsyncLocalStorage<((signal?: AbortSignal) => Promise<void>) | undefined>()

/** Guard each parser request against pauses and delegated access changes.
 * Verification itself may need transport and must not recursively verify. */
export function withSourceRequestGuard<T>(authorize: ((signal?: AbortSignal) => Promise<void>) | undefined, work: () => T): T {
  return authorize ? sourceChecks.run(authorize, work) : work()
}

/** Fetch through the configured dispatcher with a bounded timeout and retry. */
export async function httpFetch(url: string, options: HttpFetchOptions = {}): Promise<Response> {
  const { method, headers, body, redirect, signal, dispatcher } = options
  const timeoutMs = positiveDuration(options.timeoutMs, 30000)
  const retries = nonNegativeInteger(options.retries, 1)
  const deadlineAt = options.deadlineAt !== undefined && Number.isFinite(options.deadlineAt)
    ? options.deadlineAt
    : undefined
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    throwIfAborted(signal)
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      lastError = new DOMException('The operation timed out', 'TimeoutError')
      break
    }
    const checkSource = sourceChecks.getStore()
    if (checkSource) await sourceChecks.run(undefined, () => checkSource(signal))
    const grant = options.beforeSend?.()
    if (grant) await grant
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
        ...(dispatcher !== undefined ? { dispatcher } : {}),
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


/** Resolve every address for a host and reject the set if any is private. */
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

/** Caller-supplied resolver, injectable for rebinding tests. */
export type AddressResolver = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>

type ResolvedAddress = { address: string; family: 4 | 6 }
const approvedHost = new AsyncLocalStorage<{ origin: string; target: ResolvedAddress }>()

/** Retain the specific address approved for this operation, including async retries.
 * A long-running operation cannot outlive an approval cache or borrow another request's address. */
export function withValidatedHost<T>(url: string, addresses: readonly ResolvedAddress[], run: () => T): T {
  if (!addresses.length) throw new Error('No approved address')
  return approvedHost.run({ origin: new URL(url).origin, target: { ...addresses[0]! } }, run)
}

/**
 * Fetch through an address pinned before the request. Validating a hostname and
 * then letting fetch resolve it again allows DNS rebinding: the second lookup
 * can return a different address. Resolve once, pin that address, and connect
 * only to it.
 */
export async function httpFetchPinned(
  url: string,
  options: HttpFetchOptions & { resolve?: AddressResolver } = {},
): Promise<Response> {
  const parsed = new URL(url)
  const approved = approvedHost.getStore()
  if (approved?.origin === parsed.origin) {
    const { address, family } = approved.target
    // The proxy may have independent DNS. Retain the URL authority for HTTP
    // and TLS, but connect directly to the previously checked address.
    return httpFetch(url, { ...options, dispatcher: pinnedDispatcher(address, family, true),
      redirect: options.redirect === 'manual' ? 'manual' : 'error' })
  }
  if (isIP(normalizeHostname(parsed.hostname)) !== 0) return httpFetch(url, options)
  // The unit suite stubs global fetch and uses synthetic hostnames; resolving
  // them would make every network test depend on real DNS.
  if (process.env.VITEST !== undefined && options.resolve === undefined && testResolver === undefined) {
    return httpFetch(url, options)
  }
  const resolve = options.resolve ?? testResolver ?? (async (hostname: string) => (await lookup(hostname, { all: true, verbatim: true })).map(entry => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 })))
  const addresses = await resolve(normalizeHostname(parsed.hostname))
  if (addresses.length === 0) throw new Error(`host does not resolve: ${normalizeHostname(parsed.hostname)}`)
  const { resolve: _resolve, ...rest } = options
  return httpFetch(url, { ...rest, dispatcher: pinnedDispatcher(addresses[0]!.address, addresses[0]!.family) })
}

/**
 * One agent per pinned address. A fresh agent per request left sockets open
 * until GC; this keeps at most 32 and destroys the oldest.
 */
const pinnedDispatchers = new Map<string, Dispatcher>()
function pinnedDispatcher(address: string, family: 4 | 6, direct = false): Dispatcher {
  const key = [address, family, direct || !proxyOptions ? 'direct' : 'proxy'].join('/')
  const existing = pinnedDispatchers.get(key)
  if (existing !== undefined) return existing
  // EnvHttpProxyAgent applies connect.lookup to its direct Agent, including
  // NO_PROXY and protocols with no proxy. Its proxy transport dials the
  // configured proxy separately, with its own connector.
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
  options: HttpFetchOptions & { resolve?: AddressResolver } = {},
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
