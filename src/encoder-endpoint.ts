/** The browser warning and published vector key must compare the same URL. */
export function encoderAddress(config: { embeddingProvider: string; embeddingBaseUrl: string }): string {
  const raw = config.embeddingBaseUrl.trim() || (config.embeddingProvider === 'ollama' ? 'http://127.0.0.1:11434' : '')
  let address = raw
  try {
    const url = new URL(raw)
    url.username = url.password = url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '')
    url.searchParams.sort()
    address = url.href
  } catch { /* Invalid endpoints cannot embed. Still isolate their cache. */ }
  return address
}
