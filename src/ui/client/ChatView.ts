import { useEffect, useRef } from 'react'
import { watchSession } from './session-events.js'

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
