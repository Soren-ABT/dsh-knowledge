import { httpFetch, isBlockedUrlHost } from './net.js'
import { extractHtmlDocument } from './parse.js'
import { readResponseBytes } from './response-body.js'

const MAX_URL_BYTES = 8 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

function documentFormat(url: URL, type: string): 'html' | 'markdown' {
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html'
  if (type === 'text/markdown' || type === 'text/x-markdown') return 'markdown'
  if (/\.(?:md|markdown)$/i.test(url.pathname) && ['', 'text/plain', 'application/octet-stream'].includes(type)) return 'markdown'
  if (type === '') return 'html' // Legacy servers that omit the header.
  throw new Error(`Expected an HTML page or Markdown document (content-type: ${type})`)
}

/** Fetch and extract one snapshot for both import and refresh. The time
 * budget covers every redirect, retry and body read. */
export async function fetchUrlDocument(url: string, external: AbortSignal): Promise<{ title: string; text: string }> {
  const signal = AbortSignal.any([external, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
  let current: URL
  try { current = new URL(url) } catch { throw new Error('invalid URL') }
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`URL protocol not allowed: ${current.protocol}`)
    if (isBlockedUrlHost(current.hostname)) throw new Error(`URL host not allowed: ${current.hostname}`)
    const response = await httpFetch(current.toString(), {
      method: 'GET', headers: { 'user-agent': 'dsh-knowledge/0.1 (+knowledge-base-import)' },
      signal, redirect: 'manual',
    })
    try {
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location) throw new Error(`URL redirect without Location (HTTP ${response.status})`)
        current = new URL(location, current)
        continue
      }
      if (!response.ok) throw new Error(`URL fetch failed: HTTP ${response.status}`)
      const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
      const format = documentFormat(current, type)
      const bytes = await readResponseBytes(response, MAX_URL_BYTES, signal, () => new Error('URL document exceeds the 8 MiB limit'))
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: format === 'markdown' }).decode(bytes) }
      catch { throw new Error('Markdown URL must contain UTF-8 text') }
      if (format === 'markdown' && text.includes('\0')) throw new Error('Markdown URL contains binary data')
      const extracted = format === 'markdown' ? { title: '', text } : await extractHtmlDocument(text)
      signal.throwIfAborted()
      if (!extracted.text.trim()) throw new Error('URL returned no extractable text')
      return extracted
    } finally {
      // Redirects and rejected MIME/status responses may still own a connection.
      if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
    }
  }
  throw new Error('URL redirect limit exceeded')
}
