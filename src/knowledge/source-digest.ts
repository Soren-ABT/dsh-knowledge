import { createHash } from 'node:crypto'
import type { SourceReference } from './source-reference.js'

/** Content identity, never an access grant. The reader also checks the live invocation scope. */
export function passageFingerprint(ref: Omit<SourceReference, 'fingerprint'>, passage: string): string {
  return createHash('sha256').update(JSON.stringify([
    ref.baseId, ref.docId, ref.chunkId, ref.index, ref.revision ?? null, ref.start, ref.end, passage,
  ])).digest('hex')
}
