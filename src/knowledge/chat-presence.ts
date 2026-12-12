import { createHash } from 'node:crypto'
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
  cancel: () => void
  auxiliary: AbortController
  researching: boolean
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
      const timer = setTimeout(finish, 30_000)
      timer.unref()
      view.disconnect = finish
      this.reconcile(session)
      if (connection.aborted) finish()
      else connection.addEventListener('abort', finish, { once: true })
    })
  }

  begin(session: string, messageId: string, rpcId: string | undefined, cancel: () => void): void {
    this.end(session)
    const runId = createHash('sha256').update(JSON.stringify([session, rpcId ?? messageId])).digest('hex')
    this.turns.set(session, { rpcId, runId, cancel, auxiliary: new AbortController(), researching: false })
    this.reconcile(session)
  }

  auxiliarySignal(session: string) { return this.turns.get(session)?.auxiliary.signal }

  research(session: string) {
    const turn = this.turns.get(session)
    if (!turn) return
    turn.researching = true
    clearTimeout(turn.timer)
    return { runId: turn.runId, userId: () => turn.owner?.userId ?? null }
  }

  private reconcile(session: string) {
    const turn = this.turns.get(session)
    if (!turn?.rpcId) return
    const views = [...this.pages.values()].filter(view => view.session === session)
    const rpcId = turn.rpcId
    const matches = views.filter(view => view.expires > Date.now() && view.submissions.delete(rpcId))
    if (!turn.owner && matches.length === 1) turn.owner = matches[0]
    if (!turn.owner || turn.researching) return
    if (views.some(view => view.disconnect && view.userId === turn.owner!.userId)) {
      clearTimeout(turn.timer)
      turn.timer = undefined
    } else if (!turn.timer) {
      // A reload or a second viewer can take over during this interval.
      turn.timer = setTimeout(() => {
        if (this.turns.get(session) !== turn || turn.researching) return
        this.end(session)
        turn.auxiliary.abort()
        turn.cancel()
      }, 3_000)
      turn.timer.unref()
    }
  }

  end(session: string) {
    clearTimeout(this.turns.get(session)?.timer)
    this.turns.delete(session)
  }

  dispose() {
    for (const session of this.turns.keys()) this.end(session)
    for (const view of this.pages.values()) view.disconnect?.()
    this.pages.clear()
  }
}
