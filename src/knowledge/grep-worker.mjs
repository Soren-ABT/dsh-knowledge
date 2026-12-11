import { parentPort, workerData } from 'node:worker_threads'

// The caller has a wall-clock termination timer. Even a short line can
// require exponential time for a valid JavaScript regular expression.
const { text, pattern, ignoreCase, cap } = workerData
try {
  const regex = new RegExp(pattern, ignoreCase ? 'gi' : 'g')
  const matches = []
  let totalMatches = 0
  let start = 0
  let line = 0
  scan: while (start <= text.length) {
    line++
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    let cut = Math.min(end, start + 2000)
    if (cut < end && /[\uD800-\uDBFF]/.test(text[cut - 1]) && /[\uDC00-\uDFFF]/.test(text[cut])) cut--
    const value = text.slice(start, cut)
    regex.lastIndex = 0
    for (let found = regex.exec(value); found; found = regex.exec(value)) {
      const charStart = start + found.index
      if (matches.length < cap) matches.push({ line, charStart, charEnd: charStart + found[0].length })
      if (!found[0].length) regex.lastIndex = found.index + 1
      if (++totalMatches >= 50_000) break scan
    }
    start = end + 1
  }
  parentPort.postMessage({ totalMatches, matches })
} catch (error) {
  parentPort.postMessage({ error: String(error.message).slice(0, 1024) })
}
