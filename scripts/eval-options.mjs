import { readFileSync } from 'node:fs'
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

const nonblank = value => typeof value === 'string' && value.trim().length > 0

// Validate the entire file before opening a connection. An empty substring
// matches every title and would silently inflate both hit rate and MRR.
export function readEvaluationSet(path, args) {
  const set = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(set?.questions) || !set.questions.length) throw new Error('no questions in eval set')
  if (args.base !== undefined && !nonblank(args.base)) throw new Error('--base must be a nonblank library ID')
  for (const [index, row] of set.questions.entries()) {
    const label = `Question ${index + 1}`
    if (!nonblank(row?.query)) throw new Error(`${label} needs a nonblank query`)
    if (row.query.length > 2000) throw new Error(`${label} query must not exceed 2000 characters`)
    if (!Array.isArray(row.expect) || !row.expect.length || !row.expect.every(nonblank)) {
      throw new Error(`${label} needs an expect array of nonblank title strings`)
    }
    if (row.baseId !== undefined && !nonblank(row.baseId)) throw new Error(`${label} has an invalid baseId`)
    if (row.groundTruth !== undefined && typeof row.groundTruth !== 'string') throw new Error(`${label} has invalid groundTruth`)
  }
  const limit = args.topK === undefined ? (set.topK === undefined ? 5 : set.topK) : Number(args.topK)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('topK must be an integer from 1 to 50')
  return { questions: set.questions, topK: limit }
}

export function titleMetrics(hits, expected) {
  let firstRank = 0
  const found = expected.filter(label => {
    const rank = hits.findIndex(hit => hit.documentTitle.includes(label)) + 1
    if (rank && (!firstRank || rank < firstRank)) firstRank = rank
    return rank > 0
  })
  return { found, firstRank, hit: firstRank > 0, mrr: firstRank ? 1 / firstRank : 0 }
}
