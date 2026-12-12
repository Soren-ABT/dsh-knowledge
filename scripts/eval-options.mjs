import { parseArgs } from 'node:util'

export function evaluationArgs(allowMode = false) {
  const field = { type: 'string' }
  const args = parseArgs({ options: { file: field, base: field, topK: field, ...(allowMode && { mode: field }) } }).values
  if (args.mode !== undefined && !['auto', 'hybrid', 'lexical', 'vector'].includes(args.mode)) {
    throw new Error('mode must be auto, hybrid, lexical or vector')
  }
  return args
}

export function evaluatedMode(result, requested) {
  const status = result.retrieval
  // Empty searches can echo a mode even when neither lane ran.
  const actual = status && !status.lexical?.succeeded && !status.vector?.succeeded
    ? 'none'
    : status?.effectiveMode ?? result.mode ?? 'unknown'
  if (requested && requested !== 'auto' && requested !== actual) {
    throw new Error(`Requested ${requested} retrieval but got ${actual}. No comparison scores produced.`)
  }
  // Successful aggregate lanes can still contain a failed encoder group.
  const lanes = requested === 'hybrid' ? ['lexical', 'vector'] : [requested]
  if (requested && requested !== 'auto') {
    for (const lane of lanes) {
      const detail = status?.[lane]
      if (!detail?.attempted || !detail.succeeded || detail.errorCode !== undefined) {
        throw new Error(`Incomplete ${lane} retrieval. No comparison scores produced.`)
      }
    }
  }
  return status?.vector?.errorCode || status?.lexical?.errorCode ? actual + ' (degraded)' : actual
}

export function evaluationTopK(args, set) {
  const limit = args.topK === undefined ? (set.topK === undefined ? 5 : set.topK) : Number(args.topK)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('topK must be an integer from 1 to 50')
  return limit
}
