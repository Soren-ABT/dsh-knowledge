import { httpFetchPinned, normalizeHostname, resolveAllAddresses, withValidatedHost } from './net.js'
import { untilAbort } from './shared-work.js'
import { isBlockedUrlHost } from './url-host.js'

export class UnsupportedModelRedirect extends Error {}

function isHubDestination(target: URL): boolean {
  return target.protocol === 'https:' && !target.username && !target.password && !target.port
    && (target.hostname === 'huggingface.co' || target.hostname === 'cdn-lfs.huggingface.co'
      || target.hostname === 'cas-bridge.xethub.hf.co' || /^cdn-lfs(?:-[a-z0-9-]+)?\.hf\.co$/.test(target.hostname)
      || /^[a-z0-9-]+\.aws\.cdn\.hf\.co$/.test(target.hostname))
}

/**
 * Only the official Hub can hand downloads to its signed CDN. A configured
 * mirror serves files directly. Resolve and pin every hop independently,
 * keeping the Hub token off mirrors and CDN requests.
 */
export async function fetchHubModelFile(url: string, { signal, offset, authenticate, fetcher }: {
  signal: AbortSignal
  offset?: number
  authenticate?: boolean
  fetcher?: typeof fetch
}): Promise<Response> {
  const source = new URL(url)
  const hub = source.origin === 'https://huggingface.co' || source.origin === 'https://hf.co'
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)
  if (source.username || source.password || (source.protocol !== 'https:' && !(local && source.protocol === 'http:'))) {
    throw new Error('Unsupported model download source')
  }
  let target = source
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted()
    const host = normalizeHostname(target.hostname)
    if (!local && isBlockedUrlHost(host)) throw new Error('Private address not allowed: ' + host)
    const addresses = await untilAbort(resolveAllAddresses(host, local
      ? ip => ip !== '127.0.0.1' && ip !== '::1'
      : isBlockedUrlHost), signal)
    signal.throwIfAborted()
    const headers: Record<string, string> = offset ? { Range: `bytes=${offset}-` } : {}
    if (authenticate && hub && target.origin === source.origin) {
      const token = process.env.HF_TOKEN ?? process.env.HF_ACCESS_TOKEN
      if (token) headers.authorization = `Bearer ${token}`
    }
    const options = { signal, headers, redirect: 'manual' as const }
    const response = await withValidatedHost(target.href, addresses, () => fetcher
      ? fetcher(target.href, options)
      : httpFetchPinned(target.href, { ...options, retries: 0, timeoutMs: 30 * 60_000 }))
    if (response.status < 300 || response.status >= 400) return response
    await response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!hub || !location || ![301, 302, 303, 307, 308].includes(response.status)) break
    const next = URL.parse(location, target)
    if (!next || !isHubDestination(next)) break
    target = next
  }
  throw new UnsupportedModelRedirect('The model source returned an unsupported redirect.')
}
