/** Hub identifiers are also relative cache keys. Keep the same rules on
 * every platform, including when an existing cache is moved to Windows. */
export function validateHuggingFaceRepoId(id: string): string {
  const value = typeof id === 'string' ? id.trim() : ''
  const parts = value.split('/')
  if (value.length < 3 || value.length > 200 || parts.length > 2 || value.includes('..') || value.includes('--')
    || parts.some(part => !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,95}$/.test(part)
      || /[.-]$|\.git$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw new Error('invalid Hugging Face repository id; expected "owner/model" without paths or ".."')
  }
  return value
}

/** Accept HTTPS mirrors (including a path prefix) and local HTTP mirrors.
 * Validate at download time, so a broken override cannot block offline use. */
export function resolveHuggingFaceEndpoint(configured?: string): string {
  const value = configured?.trim() || process.env.HF_ENDPOINT?.trim() || 'https://huggingface.co'
  let url: URL
  try { url = new URL(value) } catch { throw new Error('The Hugging Face download source must be a valid HTTPS URL.') }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('The Hugging Face download source must use HTTPS and cannot contain credentials, query parameters or fragments.')
  }
  return url.toString().replace(/\/+$/, '')
}
