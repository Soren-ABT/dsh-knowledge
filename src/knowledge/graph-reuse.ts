import { createHash } from 'node:crypto'
import type { GraphNetwork, Guard } from './graph-inference.js'
import type { GraphPassages } from './graph-passages.js'
import type { SourceScore } from './graph-reader.js'

type Memo = { result: SourceScore[] } | { ready: Promise<void> }
const banks = new WeakMap<GraphPassages, WeakMap<GraphNetwork, Map<string, Memo>>>()
const LIMIT = 16

function clone(scores: SourceScore[]) {
  return scores.map(({ id, raw, hint }) =>
    hint ? { id, raw, hint: { ...hint, term: hint.term.slice() } } : { id, raw },
  )
}

/** A repeated request may ask for a different page size. Reuse only
 * neural ordering, scoped to one immutable passage bank and model.
 * The caller always loads and checks the live documents again. */
export async function reuseGraphRanking(
  bank: GraphPassages,
  net: GraphNetwork,
  mode: string,
  query: string,
  seeds: readonly SourceScore[],
  guard: Guard,
  compute: () => Promise<SourceScore[]>,
): Promise<SourceScore[]> {
  guard()
  if (!seeds.every((s) => Number.isFinite(s.raw))) throw new Error('Invalid graph seed')
  const key = createHash('sha256')
    .update(JSON.stringify([mode, query, seeds.map((s) => [s.id, s.raw])]))
    .digest('hex')
  let networks = banks.get(bank)
  if (!networks) banks.set(bank, (networks = new WeakMap()))
  let recent = networks.get(net)
  if (!recent) networks.set(net, (recent = new Map()))
  for (;;) {
    const record = recent.get(key)
    if (!record) break
    if ('result' in record) {
      recent.delete(key)
      recent.set(key, record)
      return clone(record.result)
    }
    // Never pass an exception or the owner's cancellation to a second request.
    await record.ready
    guard()
  }
  if (recent.size >= LIMIT) {
    for (const [k, item] of recent) {
      if ('result' in item) {
        recent.delete(k)
        break
      }
    }
  }
  const room = recent.size < LIMIT
  let wake!: () => void
  if (room)
    recent.set(key, {
      ready: new Promise<void>((resolve) => {
        wake = resolve
      }),
    })
  try {
    const value = await compute()
    guard()
    if (room && value.length >= 2 && value.length <= 256 && value.every((v) => Number.isFinite(v.raw))) {
      recent.set(key, { result: clone(value) })
    }
    return value
  } finally {
    if (room) {
      const current = recent.get(key)
      if (current && 'ready' in current) recent.delete(key)
      wake()
    }
  }
}
