import { Worker } from 'node:worker_threads'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'

const MAX_PATTERN_CHARS = 2048
const MAX_TEXT_CHARS = 64 * 1024 * 1024
const MAX_CONCURRENT_GREPS = 2
const DEFAULT_GREP_TIMEOUT_MS = 1500
const SNIPPET_PAD = 60
const MAX_MATCH_SNIPPET_SPAN = 2060

interface Scan {
  totalMatches: number
  truncated: boolean
  matches: Array<{ line: number; charStart: number; charEnd: number }>
}

export interface DocumentGrepResult {
  totalMatches: number
  truncated: boolean
  matches: Array<{ line: number; charStart: number; charEnd: number; snippet: string }>
}

let running = 0

/**
 * Worker-isolated regex scan over a document's text. Keeps adversarial or
 * expensive patterns off the host event loop, enforces bounded concurrency and
 * wall-clock timeout, and guarantees worker termination on settle or abort.
 */
export async function documentGrep(
  text: string,
  pattern: string,
  ignoreCase: boolean,
  cap: number,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_GREP_TIMEOUT_MS,
): Promise<DocumentGrepResult> {
  if (pattern.length > MAX_PATTERN_CHARS) throw new Error('Regular expression exceeds 2048 characters')
  if (text.length > MAX_TEXT_CHARS) throw new Error('Use a text slice for documents over 64 Mi characters')
  if (running >= MAX_CONCURRENT_GREPS) throw new Error('Document pattern search is busy')
  signal?.throwIfAborted()

  const worker = new Worker(new URL('./grep-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { text, pattern, ignoreCase, cap },
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16 },
  })
  running++

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const result = await new Promise<Scan>((resolve, reject) => {
      let settled = false
      const finish = (error?: unknown, value?: Scan): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (onAbort !== undefined) { signal?.removeEventListener('abort', onAbort); onAbort = undefined }
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
        // Absorb any stray error emitted while terminate() tears down the thread.
        worker.on('error', () => {})
        if (error !== undefined) reject(error)
        else resolve(value!)
      }
      const onMessage = (data: Scan | { error: string }): void => {
        if ('error' in data) finish(new Error(`invalid regex: ${data.error}`))
        else finish(undefined, data)
      }
      const onError = (error: Error): void => finish(error)
      const onExit = (code: number): void => finish(new Error(`Pattern search exited early (${code})`))

      onAbort = () => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) { onAbort(); return }

      timer = setTimeout(() => finish(new Error('Document regular expression timed out')), timeoutMs)
      timer.unref?.()

      worker.once('message', onMessage)
      worker.once('error', onError)
      worker.once('exit', onExit)
    })

    const matches = result.matches.map(match => {
      const start = snapSliceStart(text, Math.max(0, match.charStart - SNIPPET_PAD))
      const end = snapSliceEnd(text, Math.min(text.length, match.charEnd + SNIPPET_PAD, match.charStart + MAX_MATCH_SNIPPET_SPAN))
      return { ...match, snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` }
    })
    return { ...result, matches }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    try { await worker.terminate() } catch { /* ignore teardown errors */ } finally { running-- }
  }
}
