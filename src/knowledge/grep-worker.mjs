import { lineBreaks } from './line-breaks.mjs'
import { parentPort, workerData } from 'node:worker_threads'

// The caller enforces a wall-clock termination timer. Even a short line can
// require exponential time for a valid JavaScript regular expression.
const { text, pattern, ignoreCase, cap } = workerData
try {
  const regex = new RegExp(pattern, ignoreCase ? 'gi' : 'g')
  const matches = []
  let totalMatches = 0
  let truncated = false
  let start = 0
  let line = 0
  lineBreaks.lastIndex = 0
  scan: while (start <= text.length) {
    line++
    const newline = lineBreaks.exec(text)
    const end = newline?.index ?? text.length
    // Match the entire line. Cutting it changes anchors and hides suffixes.
    const value = text.slice(start, end)
    regex.lastIndex = 0
    for (let found = regex.exec(value); found; found = regex.exec(value)) {
      if (totalMatches === 50_000) { truncated = true; break scan }
      totalMatches++
      const charStart = start + found.index
      if (matches.length < cap) matches.push({ line, charStart, charEnd: charStart + found[0].length })
      if (!found[0].length) regex.lastIndex = found.index + 1
    }
    if (!newline) break
    start = lineBreaks.lastIndex
  }
  parentPort?.postMessage({ totalMatches, matches, truncated })
} catch (error) {
  parentPort?.postMessage({ error: String(error instanceof Error ? error.message : error).slice(0, 1024) })
}
