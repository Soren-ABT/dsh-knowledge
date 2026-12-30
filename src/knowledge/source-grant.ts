import { AuthError } from './auth/service.js'
import type { ProcessingGate } from './processing-gate.js'

export interface SourceEvidence { epoch: AbortSignal; until: number }
export interface SourceGrant {
  signal: AbortSignal
  authorize(attempt?: AbortSignal): Promise<void>
  current(): boolean
  validate(): void
}

/** Bind retained bytes to the signed-in reader, named file and digest.
 * A pause invalidates dispatch evidence. Admitted writes may drain on their
 * existing grant, but session and policy changes remain immediately terminal. */
export function namedSourceGrant(baseId: string, gate: ProcessingGate, lifetime: AbortSignal, ttl: number,
  verify: (signal: AbortSignal) => Promise<void>, policyValid: () => boolean, initial?: SourceEvidence): SourceGrant {
  const revoked = new AbortController(), signal = AbortSignal.any([lifetime, revoked.signal])
  let evidence = initial
  const deny = (): never => {
    const error = new AuthError(403, 'forbidden', 'The import source is unavailable')
    revoked.abort(error)
    throw error
  }
  const check = () => { signal.throwIfAborted(); if (!policyValid()) deny() }
  return {
    signal,
    current: () => !signal.aborted && policyValid() && !!evidence && evidence.epoch === gate.signal
      && !evidence.epoch.aborted && Date.now() < evidence.until,
    validate() {
      check()
      if (!evidence || Date.now() >= evidence.until) deny()
    },
    async authorize(attempt) {
      const owner = attempt ? AbortSignal.any([signal, attempt]) : signal
      for (;;) {
        await gate.wait(baseId, owner)
        owner.throwIfAborted()
        check()
        const epoch = gate.signal
        if (epoch.aborted) continue
        if (evidence?.epoch === epoch && Date.now() < evidence.until) return
        try {
          await verify(AbortSignal.any([owner, epoch]))
          owner.throwIfAborted()
          if (epoch.aborted) continue
          check()
          evidence = { epoch, until: Date.now() + ttl }
          return
        } catch (error) {
          owner.throwIfAborted()
          if (epoch.aborted) continue
          // Also stop the parent parser. Its provider fallback must never
          // convert a denied source into a successful lexical-only import.
          revoked.abort(error)
          throw error
        }
      }
    },
  }
}
