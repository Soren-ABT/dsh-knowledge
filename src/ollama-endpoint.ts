/** Canonical server identity shared by the HTTP service and its settings panel. */
export function ollamaBase(raw: string): string {
  const url = new URL(raw.trim() || 'http://127.0.0.1:11434')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Ollama requires an HTTP(S) base URL without credentials, query or fragment')
  }
  return url.href.replace(/\/+$/, '')
}
