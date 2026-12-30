import { createHash } from 'node:crypto'
import { untilAbort } from './shared-work.js'
import { InvalidRequestError } from './service-errors.js'

interface Page {
  session: string
  userId: string | null
  sequence: number
  expires: number
  disconnect?: () => void
  submissions: Set<string>
}
interface Turn {
  rpcId?: string
  runId: string
  owner?: Page
  readerId?: string
  cancel: () => void
  auxiliary: AbortController
  researching: boolean
  claimed?: boolean
  grace?: number
  active?: AbortController
  resume?: () => void
  waiting?: Promise<void>
  timer?: NodeJS.Timeout
}

const id = /^[A-Za-z0-9_-]{8,160}$/

/**
 * Correlate the Harness submission echo with the identical user message RPC.
 * Used only for accounting and disconnect handling, never for source access.
 */
export class ChatPresence {
  private readonly pages = new Map<string, Page>()
  private readonly turns = new Map<string, Turn>()

  observe(body: Record<string, unknown>, userId: string | null, connection: AbortSignal): Promise<void> | undefined {
    const { session, page, sequence, action, rpcId } = body
    if (typeof session !== 'string' || !id.test(session) || typeof page !== 'string' || !id.test(page)
      || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1
      || (action !== 'watch' && action !== 'submit')
      || (action === 'submit' && (typeof rpcId !== 'string' || !id.test(rpcId)))) {
      throw new InvalidRequestError('Invalid chat presence update')
    }
    const now = Date.now()
    for (const [key, view] of this.pages) if (!view.disconnect && view.expires <= now) this.pages.delete(key)
    const key = JSON.stringify([session, page, userId])
    if (!this.pages.has(key) && this.pages.size >= 4096) throw new InvalidRequestError('Too many active chat pages')
    const view: Page = this.pages.get(key) ?? { session, userId, sequence: 0, expires: 0, submissions: new Set() }
    view.expires = now + 150_000
    this.pages.set(key, view)
    if (action === 'submit' && typeof rpcId === 'string') {
      if (view.submissions.size >= 64) view.submissions.delete(view.submissions.values().next().value!)
      view.submissions.add(rpcId)
      this.reconcile(session)
      return
    }
    if (sequence <= view.sequence) return
    view.sequence = sequence
    view.disconnect?.()
    // Closing a browser need not fire pagehide. Hold one ordinary fetch per
    // active view so HTTP disconnects also release it. Renew before proxy timeouts.
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        connection.removeEventListener('abort', finish)
        if (view.disconnect === finish) {
          view.disconnect = undefined
          this.reconcile(session)
        }
        resolve()
      }
      // A successful long poll needs a network round trip to renew. Keep
      // the lease for that handoff even if research grace is set to zero.
      // An explicit disconnect still calls finish immediately.
      let timer = setTimeout(() => {
        connection.removeEventListener('abort', finish)
        timer = setTimeout(finish, 3000)
        timer.unref()
        resolve()
      }, 30_000)
      timer.unref()
      view.disconnect = finish
      this.reconcile(session)
      if (connection.aborted) finish()
      else connection.addEventListener('abort', finish, { once: true })
    })
  }

  begin(session: string, messageId: string, rpcId: string | undefined, cancel: () => void, readerId?: string): void {
    const current = this.turns.get(session)
    const runId = createHash('sha256').update(JSON.stringify([session, rpcId ?? messageId])).digest('hex')
    if (current?.runId === runId && current.readerId === readerId) return
    this.end(session)
    this.turns.set(session, { rpcId, runId, cancel, readerId, auxiliary: new AbortController(), researching: false })
    this.reconcile(session)
  }

  currentRun(session: string) { return this.turns.get(session)?.runId }

  auxiliarySignal(session: string) { return this.turns.get(session)?.auxiliary.signal }

  // A turn owns one approval even if a provider emits parallel calls.
  claim(session: string) {
    const turn = this.turns.get(session)
    if (turn?.claimed) return false
    if (turn) turn.claimed = true
    return true
  }

  /** Release a turn's approval claim if confirmation was declined/errored or capacity failed. */
  release(session: string): void {
    const turn = this.turns.get(session)
    if (turn) turn.claimed = false
  }

  research(session: string, graceSeconds?: number) {
    const turn = this.turns.get(session)
    if (!turn) return
    turn.researching = true
    clearTimeout(turn.timer)
    turn.timer = undefined
    turn.grace = graceSeconds === undefined ? undefined : graceSeconds * 1000
    this.reconcile(session)
    return {
      runId: turn.runId, userId: () => turn.readerId ?? turn.owner?.userId ?? null,
      // Only the interrupted model request is retried. Search results,
      // the step counter and the outer deadline remain with runResearch.
      async decide<T>(signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
        for (;;) {
          signal.throwIfAborted()
          if (!turn.researching) throw new DOMException('Turn ended', 'AbortError')
          if (turn.waiting) {
            await untilAbort(turn.waiting, signal)
            continue
          }
          const active = turn.active = new AbortController()
          const request = AbortSignal.any([signal, active.signal])
          try {
            const result = await untilAbort(call(request), request)
            request.throwIfAborted()
            return result
          } catch (error) {
            if (!active.signal.aborted || signal.aborted || !turn.researching) throw error
          } finally {
            if (turn.active === active) turn.active = undefined
          }
        }
      },
    }
  }

  private reconcile(session: string) {
    const turn = this.turns.get(session)
    if (!turn?.rpcId) return
    const views = [...this.pages.values()].filter(view => view.session === session)
    const rpcId = turn.rpcId
    const matches = views.filter(view =>
      (turn.readerId === undefined || view.userId === turn.readerId)
      && view.expires > Date.now() && view.submissions.delete(rpcId))
    if (!turn.owner && matches.length === 1) turn.owner = matches[0]
    if (!turn.owner || (turn.researching && turn.grace === undefined)) return
    if (views.some(view => view.disconnect && view.userId === turn.owner!.userId)) {
      clearTimeout(turn.timer)
      turn.timer = undefined
      turn.resume?.()
      turn.waiting = turn.resume = undefined
    } else if (!turn.timer && !turn.waiting) {
      // A reload or a second viewer can take over during this interval.
      turn.timer = setTimeout(() => {
        if (this.turns.get(session) !== turn) return
        if (turn.researching) {
          turn.timer = undefined
          turn.waiting = new Promise<void>(resolve => { turn.resume = resolve })
          turn.active?.abort()
          return
        }
        this.end(session)
        turn.auxiliary.abort()
        turn.cancel()
      // A delegated browser can wait for both the proxy and the indexer
      // while renewing its long poll. Explicit Stop bypasses this timer.
      }, turn.grace ?? (turn.readerId === undefined ? 3_000 : 15_000))
      turn.timer.unref()
    }
  }

  end(session: string) {
    const turn = this.turns.get(session)
    if (!turn) return
    clearTimeout(turn.timer)
    turn.researching = false
    turn.active?.abort()
    turn.resume?.()
    turn.waiting = turn.resume = undefined
    this.turns.delete(session)
  }

  dispose() {
    for (const session of this.turns.keys()) this.end(session)
    for (const view of this.pages.values()) view.disconnect?.()
    this.pages.clear()
  }
}
