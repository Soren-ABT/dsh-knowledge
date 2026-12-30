import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'

// A private Harness can serve chat on a different origin from its anonymous
// KB. Relay only the read-only viewer resources from the configured
// public endpoint. Authenticated deployments use the shared gateway instead.
const viewerPath = /^\/api\/knowledge\/viewer\/(documents\/[\w-]+\/(citation-view|text-window|page-image|raw))$/

export function registerPublicViewer(ctx: Context, origin: string) {
  ctx.on('webserver/request', async (req, res, next) => {
    if (req.method !== 'GET' || !req.url?.startsWith('/api/knowledge/viewer/')) return next()
    const parsedUrl = new URL(req.url, origin)
    const match = viewerPath.exec(parsedUrl.pathname)
    if (!match) return next()
    const isInlineHtml = match[2] === 'raw'
    if (isInlineHtml && parsedUrl.searchParams.get('inline') !== '1') return next()
    // An anonymous KB is loopback-only. Keep that boundary on both ends
    // even when the Harness itself also accepts network connections.
    const peer = req.socket?.remoteAddress?.replace(/^::ffff:/, '')
    const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
    const hasForwarding = Object.entries(req.headers).some(
      ([name, value]) => value !== undefined && (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')),
    )
    const rawFetchSite = req.headers['sec-fetch-site']
    const badFetchSite = rawFetchSite !== undefined && (() => {
      const values = Array.isArray(rawFetchSite) ? rawFetchSite : [rawFetchSite]
      return values.length !== 1 || !['same-origin', 'none'].includes(values[0]!.trim().toLowerCase())
    })()
    const rawOrigin = req.headers.origin
    const badOrigin = rawOrigin !== undefined && (() => {
      if (Array.isArray(rawOrigin)) return true
      const trimmed = rawOrigin.trim().toLowerCase()
      if (!trimmed || trimmed === 'null' || !host) return true
      const lowerHost = host.toLowerCase()
      return trimmed !== `http://${lowerHost}` && trimmed !== `https://${lowerHost}`
    })()
    if (!peer || !['127.0.0.1', '::1'].includes(peer) ||
        hasForwarding ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host) ||
        badFetchSite ||
        badOrigin) {
      res.writeHead(403).end()
      return
    }
    const target = new URL('/knowledge/' + match[1], origin)
    target.search = parsedUrl.search
    const closed = new AbortController()
    const cancel = () => closed.abort()
    res.once('close', cancel)
    try {
      // No client credentials, request headers, redirects, or Set-Cookie.
      const upstream = await fetch(target, {
        credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(90_000)]),
      })
      const type = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      const image = match[2] === 'page-image' && upstream.ok
      const html = isInlineHtml && upstream.ok
      const allowed = image
        ? /^image\/(png|jpeg|webp)$/.test(type ?? '')
        : html
          ? type === 'text/html'
          : type === 'application/json'
      if (!upstream.body || !allowed) {
        await upstream.body?.cancel()
        throw Error('Unexpected viewer response')
      }
      const upstreamType = upstream.headers.get('content-type')?.trim()
      res.writeHead(upstream.status, {
        'content-type': html ? (upstreamType || 'text/html') : type!,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        ...(html ? { 'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" } : {}),
      })
      await pipeline(upstream.body as ReadableStream<Uint8Array>, res)
    } catch {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: { message: 'The knowledge viewer is unavailable.' } }))
    } finally {
      res.removeListener('close', cancel)
    }
  })
}
