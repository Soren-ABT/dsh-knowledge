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

let proxyApplied = false
let proxyOptions: ConstructorParameters<typeof EnvHttpProxyAgent>[0] | undefined
let localAgent: Agent | undefined
let testResolver: AddressResolver | undefined
const nativeFetch = globalThis.fetch

/** Caller-supplied resolver, injectable for DNS rebinding tests. */
export type AddressResolver = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>

export function setAddressResolver(resolver: AddressResolver | undefined): void {
  testResolver = resolver
}

const BLOCKED_URL_HOSTS = new Set([
  'localhost',
  '0.0.0.0',
  'metadata.google.internal',
])

/** Normalize a URL hostname: IPv6 literals keep their brackets in URL.hostname. */
export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
}

/** Private, loopback, link-local, CGNAT, benchmarking, multicast and reserved
 *  IPv4 space: none of it is a legitimate target for a document-supplied URL. */
function isBlockedIpv4(host: string): boolean {
  const parts = host.split('.').map(part => Number(part))
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const a = parts[0]!
  const b = parts[1]!
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 192 && b === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/** Loopback, unspecified, unique-local, link-local and multicast IPv6, plus the
 *  forms that reach the IPv4 stack (IPv4-mapped, in both notations). */
function isBlockedIpv6(host: string): boolean {
  if (host === '::' || host === '::1') return true
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mappedDotted !== null) return isBlockedIpv4(mappedDotted[1]!)
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (mappedHex !== null) {
    const high = Number.parseInt(mappedHex[1]!, 16)
    const low = Number.parseInt(mappedHex[2]!, 16)
    return isBlockedIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`)
  }
  const firstGroup = host.split(':').find(part => part.length > 0)
  const first = firstGroup === undefined ? 0 : Number.parseInt(firstGroup, 16)
  if (Number.isNaN(first)) return true
  if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true // ff00::/8 multicast
  return false
}

export function isBlockedUrlHost(hostname: string): boolean {
  const host = normalizeHostname(hostname)
  if (BLOCKED_URL_HOSTS.has(host) || host.endsWith('.localhost')) return true
  const family = isIP(host)
  if (family === 4) return isBlockedIpv4(host)
  if (family === 6) return isBlockedIpv6(host)
  return false
}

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
    proxyOptions = {}
    setGlobalDispatcher(new EnvHttpProxyAgent(proxyOptions))
  } catch {
    proxyOptions = undefined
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
  /** Redirect policy (default: follow, like fetch). SSRF guards pass 'manual' or 'error'. */
  redirect?: 'follow' | 'manual' | 'error'
  /** External abort (e.g. a delete cancelling an in-flight paid request). */
  signal?: AbortSignal
}

const sourceChecks = new AsyncLocalStorage<((signal?: AbortSignal) => Promise<void>) | undefined>()

/** Run outbound HTTP requests under a per-attempt source-grant check. */
export function withSourceRequestGuard<T>(
  check: (signal?: AbortSignal) => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  return sourceChecks.run(check, work)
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
    const sourceCheck = sourceChecks.getStore()
    if (sourceCheck) await sourceCheck(signal)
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

export interface PinnedOptions extends HttpFetchOptions {
  resolve?: AddressResolver
  /** Restricted to operator-configured service origins, never public downloads. */
  allowPrivateProvider?: boolean
}

/**
 * Fetch through an address pinned before the request to prevent DNS rebinding.
 */
export async function httpFetchPinned(
  url: string,
  options: PinnedOptions = {},
): Promise<Response> {
  const parsed = new URL(url)
  const host = normalizeHostname(parsed.hostname)
  const { resolve, allowPrivateProvider, ...rest } = options
  const approved = approvedHost.getStore()
  const previouslyChecked = approved?.origin === parsed.origin
  if (globalThis.fetch !== nativeFetch && allowPrivateProvider && !previouslyChecked && !resolve && !testResolver) {
    return httpFetch(url, { ...rest, redirect: options.redirect === 'manual' ? 'manual' : 'error' })
  }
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
