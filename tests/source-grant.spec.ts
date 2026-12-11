import { describe, expect, it, vi } from 'vitest'
import { httpFetch, withSourceRequestGuard } from '../src/knowledge/net.js'
import { ProcessingGate } from '../src/knowledge/processing-gate.js'
import { namedSourceGrant } from '../src/knowledge/source-grant.js'
import { AuthError } from '../src/knowledge/auth/service.js'

describe('source grants on outbound processor requests', () => {
  it('checks again before transport after a new epoch and at expiry', async () => {
    const lifetime = new AbortController(), gate = new ProcessingGate(lifetime.signal, new Set())
    const verified = vi.fn(async () => {}), fetcher = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('fetch', fetcher)
    try {
      const proof = namedSourceGrant('base', gate, lifetime.signal, 60_000, verified, () => true)
      await proof.authorize()
      const request = () => withSourceRequestGuard(proof.authorize, () => httpFetch('https://processor.invalid/', { retries: 0 }))
      await request()
      expect(verified).toHaveBeenCalledTimes(1)
      // A cached decision cannot cover dispatch in a later epoch.
      gate.pause()
      const waiting = request()
      verified.mockRejectedValueOnce(new AuthError(403, 'forbidden', 'file no longer available'))
      gate.resume()
      await expect(waiting).rejects.toMatchObject({ status: 403 })
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(proof.signal.aborted).toBe(true)
      const expired = namedSourceGrant('base', gate, lifetime.signal, 60_000, verified, () => true,
        { epoch: gate.signal, until: Date.now() - 1 })
      await withSourceRequestGuard(expired.authorize, () => httpFetch('https://processor.invalid/', { retries: 0 }))
      expect(verified).toHaveBeenCalledTimes(3)
    } finally { vi.unstubAllGlobals() }
  })
})
