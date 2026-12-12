import { parseArgs } from 'node:util'

export function evaluationArgs(allowMode = false) {
  const field = { type: 'string' }
  return parseArgs({ options: { file: field, base: field, topK: field, ...(allowMode && { mode: field }) } }).values
}

export function evaluationTopK(args, set) {
  const limit = args.topK === undefined ? (set.topK === undefined ? 5 : set.topK) : Number(args.topK)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('topK must be an integer from 1 to 50')
  return limit
}
