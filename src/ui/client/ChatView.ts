import { useEffect, useRef } from 'react'
import { watchSession, checkSession } from './session-events.js'

interface Snapshot {
  sessionId: string
  running: boolean
  pendingSubmissions: readonly { requestId: string }[]
}

interface Props {
  useSession<T>(select: (snapshot: Snapshot) => T): T
  useInput<T>(select: (input: { phase: string }) => T): T
}

function send(session: string, page: string, sequence: number, action: 'submit' | 'watch', extra = {}, signal?: AbortSignal) {
  return fetch('/knowledge/chat-view', {
    method: 'POST', credentials: 'same-origin', keepalive: action === 'submit',
    headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
    body: JSON.stringify({ session, page, sequence, action, ...extra }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(10_000),
  }).catch(() => undefined) // Telemetry must never block submitting a message.
}

/** Track page closure separately from tab visibility and explicit Harness Stop. */
export function ChatView({ useSession, useInput }: Props) {
  const session = useSession(s => s.sessionId)
  const running = useSession(s => s.running)
  const submissions = useSession(s => s.pendingSubmissions)
  const sending = useInput(input => input.phase === 'sending')
  const page = useRef('')
  const sequence = useRef(0)
  const active = running || !!submissions.length || sending
  const visible = useRef<string | undefined>(undefined)
  visible.current = active ? session : undefined
  useEffect(() => {
    let timer: number | undefined
    let pending: AbortController | undefined
    let unsupported = false
    let failures = 0
    const clear = () => {
      window.clearTimeout(timer)
      pending?.abort()
      pending = undefined
    }
    const refresh = async () => {
      if (unsupported) return
      clear()
      const request = pending = new AbortController()
      const response = await fetch('/knowledge/auth/chat-reader', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'x-dsh-knowledge-management': '1' },
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
      }).catch(() => undefined)
      if (request !== pending) return
      pending = undefined
      if (response?.status === 401 && response.headers?.get?.('x-knowledge-gateway') === '1') checkSession(response)
      unsupported = response?.status === 404
      if (response?.status === 204) {
        // The existing scoped HttpOnly cookie goes directly to the bridge.
        // Never copy credentials into chat state or the session log.
        if (visible.current) void fetch('/api/session/prompt/research-reader', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'x-knowledge-session': visible.current },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined)
        failures = 0
        timer = window.setTimeout(refresh, 120_000)
      } else if (!response || response.status === 408 || response.status === 429 || response.status >= 500) {
        // A transient network outage must not disable reader renewal for the tab.
        timer = window.setTimeout(refresh, Math.min(30_000, 1000 * 2 ** Math.min(5, failures++)))
      }
    }
    const stop = watchSession(change => { if (change === 'refresh') void refresh(); else clear() })
    const wake = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', wake)
    void refresh()
    return () => { document.removeEventListener('visibilitychange', wake); stop(); clear() }
  }, [])
  useEffect(() => {
    if (!active || !session || !globalThis.crypto?.randomUUID) return
    const key = page.current = crypto.randomUUID()
    let request: AbortController | undefined
    let timer: number | undefined
    const watch = async () => {
      const controller = request = new AbortController()
      const response = await send(session, key, ++sequence.current, 'watch', {}, controller.signal)
      if (controller !== request || response?.status === 401 || response?.status === 403) return
      if (response?.ok) void watch()
      else timer = window.setTimeout(watch, 1000)
    }
    const close = () => {
      window.clearTimeout(timer)
      request?.abort()
      request = undefined
    }
    let connected = true
    const reopen = () => { if (connected && !request) void watch() }
    const stop = watchSession(change => {
      close()
      connected = change === 'refresh'
      if (connected) reopen()
    })
    window.addEventListener('pagehide', close)
    window.addEventListener('pageshow', reopen)
    void watch()
    return () => {
      stop()
      close()
      window.removeEventListener('pagehide', close)
      window.removeEventListener('pageshow', reopen)
      page.current = ''
    }
  }, [active, session])

  useEffect(() => {
    if (page.current) for (const item of submissions) {
      void send(session, page.current, ++sequence.current, 'submit', { rpcId: item.requestId })
    }
  }, [session, submissions])
  return null
}
