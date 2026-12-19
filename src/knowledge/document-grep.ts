import { Worker } from 'node:worker_threads'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'

interface Scan {
  totalMatches: number
  truncated: boolean
  matches: Array<{ line: number; charStart: number; charEnd: number }>
}

let running = 0
export async function documentGrep(text: string, pattern: string, ignoreCase: boolean, cap: number, signal: AbortSignal) {
  if (pattern.length > 2048) throw new Error('Regular expression exceeds 2048 characters')
  if (text.length > 64 * 1024 * 1024) throw new Error('Use a text slice for documents over 64 Mi characters')
  if (running >= 2) throw new Error('Document pattern search is busy')
  signal.throwIfAborted()
  const worker = new Worker(new URL('./grep-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { text, pattern, ignoreCase, cap },
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16 },
  })
  running++
  const budget = AbortSignal.any([signal, AbortSignal.timeout(1500)])
  let abort: (() => void) | undefined
  try {
    const result = await new Promise<Scan>((resolve, reject) => {
      abort = () => reject(signal.aborted ? signal.reason : new Error('Document regular expression timed out'))
      budget.addEventListener('abort', abort, { once: true })
      worker.once('message', (data: Scan | { error: string }) =>
        'error' in data ? reject(new Error(`invalid regex: ${data.error}`)) : resolve(data))
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error(`Pattern search exited early (${code})`)))
    })
    const matches = result.matches.map(match => {
      const start = snapSliceStart(text, Math.max(0, match.charStart - 60))
      const end = snapSliceEnd(text, Math.min(text.length, match.charEnd + 60, match.charStart + 2060))
      return { ...match, snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` }
    })
    return { ...result, matches }
  } finally {
    if (abort) budget.removeEventListener('abort', abort)
    try { await worker.terminate() } finally { running-- }
  }
}
