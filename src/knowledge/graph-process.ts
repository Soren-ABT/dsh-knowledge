/** Native ONNX sessions live only in this short-lived process. */
import { isAbsolute } from 'node:path'
import { openNativeGraph, type GraphNetwork, type Pieces } from './graph-inference.js'
import type { GraphConfig, GraphMessage } from './graph-session.js'

let net: GraphNetwork | undefined
let active: GraphConfig | undefined
let busy = false
const guard = () => {
  if (!process.connected) throw new Error('Host unavailable')
}
const pieces = (xs: Pieces, limit: number) =>
  (Array.isArray(xs) || xs instanceof Uint16Array) &&
  xs.length <= limit &&
  xs.every((k) => Number.isInteger(k) && k >= 0 && k < 30522)
async function handle(req: GraphMessage) {
  if (!req || req.version !== 1 || !Number.isSafeInteger(req.id)) throw new Error('Invalid request')
  const { dir, device, contextual } = req.config
  if (
    typeof dir !== 'string' ||
    !isAbsolute(dir) ||
    (device !== 'cpu' && device !== 'dml') ||
    typeof contextual !== 'boolean'
  )
    throw new Error('Invalid settings')
  if (active && (dir !== active.dir || device !== active.device || contextual !== active.contextual))
    throw new Error('Inconsistent settings')
  active = req.config
  net ??= await openNativeGraph(dir, device, contextual)
  guard()
  if (req.op === 'start') return true
  if (
    req.op === 'embed' &&
    net.embed &&
    (req.limit === 136 || req.limit === 192) &&
    Array.isArray(req.rows) &&
    req.rows.length <= 96 &&
    req.rows.every((r) => pieces(r, 288))
  ) {
    return net.embed(req.rows, req.limit, guard)
  }
  if (
    (req.op === 'score' || req.op === 'read') &&
    Array.isArray(req.pairs) &&
    req.pairs.length <= 96 &&
    req.pairs.every((v) => pieces(v.body, 288) && pieces(v.prefix, 256))
  ) {
    return net[req.op](req.pairs, guard)
  }
  throw new Error('Invalid inference payload')
}
if (process.send) {
  process.once('disconnect', () => process.exit(0))
  process.on('message', async (req: GraphMessage) => {
    if (busy) process.exit(1)
    busy = true
    try {
      const value = await handle(req)
      guard()
      process.send!({ id: req.id, op: req.op, version: 1, value })
      busy = false
    } catch {
      // Do not forward inputs, paths or native error messages.
      process.exit(1)
    }
  })
}
