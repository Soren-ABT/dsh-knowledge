import { createElement, useEffect, useRef, useState } from 'react'
import { clientMode, type ClientMode } from './reader-layout.js'
import { watchSession, checkSession } from './session-events.js'

interface Snapshot {
  sessionId: string
  running: boolean
  pendingSubmissions: readonly { requestId: string }[]
}

export interface ChatViewProps {
  chatReaders?: boolean
  useSession<T>(select: (snapshot: Snapshot) => T): T
  useInput<T>(select: (input: { phase: string }) => T): T
}

const RAPID_WATCH_FLOOR_MS = 500
const MAX_WATCH_BACKOFF_MS = 10_000
const MAX_ERROR_BACKOFF_MS = 30_000

function send(session: string, page: string, sequence: number, action: 'submit' | 'watch', extra = {}, signal?: AbortSignal) {
  return fetch('/knowledge/chat-view', {
    method: 'POST', credentials: 'same-origin', keepalive: action === 'submit',
    headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
    body: JSON.stringify({ session, page, sequence, action, ...extra }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(10_000),
  }).catch(() => undefined) // Telemetry must never block submitting a message.
}

/** Track page closure separately from tab visibility and explicit Harness Stop. */
export function ChatView({ useSession, useInput, chatReaders }: ChatViewProps) {
  const session = useSession(s => s.sessionId)
  const running = useSession(s => s.running)
  const submissions = useSession(s => s.pendingSubmissions)
  const sending = useInput(input => input.phase === 'sending')
  const page = useRef('')
  const sequence = useRef(0)
  const active = running || !!submissions.length || sending
  const visible = useRef<string | undefined>(undefined)
  const submittedIds = useRef(new Set<string>())
  const submittedSession = useRef<string>('')
  visible.current = active ? session : undefined

  useEffect(() => {
    if (!chatReaders) return
    let timer: number | undefined
    let pending: AbortController | undefined
    let unsupported = false
    let failures = 0
    const clear = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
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
      if (response?.ok) {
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
        timer = window.setTimeout(refresh, Math.min(MAX_ERROR_BACKOFF_MS, 1000 * 2 ** Math.min(5, failures++)))
      }
    }
    const stop = watchSession(change => { if (change === 'refresh') void refresh(); else clear() })
    const wake = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', wake)
    void refresh()
    return () => { document.removeEventListener('visibilitychange', wake); stop(); clear() }
  }, [chatReaders])

  useEffect(() => {
    if (!active || !session || !globalThis.crypto?.randomUUID) return
    const key = page.current = crypto.randomUUID()
    submittedIds.current.clear()
    submittedSession.current = session
    let request: AbortController | undefined
    let timer: number | undefined
    let rapidReturns = 0
    let failures = 0
    const watch = async () => {
      const controller = request = new AbortController()
      const started = Date.now()
      const response = await send(session, key, ++sequence.current, 'watch', {}, controller.signal)
      if (controller !== request) return
      request = undefined
      if (response?.status === 401) {
        checkSession(response)
        return
      }
      if (response?.status === 403 || response?.status === 404) return
      if (response?.ok) {
        failures = 0
        const elapsed = Date.now() - started
        if (elapsed < RAPID_WATCH_FLOOR_MS) {
          // Avoid tight polling loops if the server returns immediately.
          const wait = Math.min(MAX_WATCH_BACKOFF_MS, RAPID_WATCH_FLOOR_MS * 2 ** Math.min(4, rapidReturns++))
          timer = window.setTimeout(watch, wait)
        } else {
          rapidReturns = 0
          void watch()
        }
      } else {
        rapidReturns = 0
        const wait = Math.min(MAX_ERROR_BACKOFF_MS, 1000 * 2 ** Math.min(5, failures++))
        timer = window.setTimeout(watch, wait)
      }
    }
    const close = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      request?.abort()
      request = undefined
    }
    let connected = true
    const reopen = () => {
      if (connected && !request && timer === undefined) void watch()
    }
    const stop = watchSession(change => {
      close()
      connected = change === 'refresh'
      if (connected) {
        rapidReturns = 0
        failures = 0
        reopen()
      }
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
      submittedIds.current.clear()
    }
  }, [active, session])

  useEffect(() => {
    if (!page.current || !session) return
    if (submittedSession.current !== session) {
      submittedIds.current.clear()
      submittedSession.current = session
    }
    const currentIds = new Set(submissions.map(item => item.requestId))
    for (const id of submittedIds.current) {
      if (!currentIds.has(id)) submittedIds.current.delete(id)
    }
    for (const item of submissions) {
      if (!item.requestId || submittedIds.current.has(item.requestId)) continue
      submittedIds.current.add(item.requestId)
      void send(session, page.current, ++sequence.current, 'submit', { rpcId: item.requestId })
    }
  }, [session, submissions])

  return null
}

/** Resolve bridge/reader mode once per mounted conversation and mount ChatView when applicable. */
export function MountedChatView(props: Omit<ChatViewProps, 'chatReaders'>) {
  const [mode, setMode] = useState<ClientMode | null>(null)
  useEffect(() => {
    if (typeof fetch !== 'function') return
    const controller = new AbortController()
    void clientMode(controller.signal)
      .then(resolved => { if (!controller.signal.aborted) setMode(resolved) })
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  if (!mode || (mode.bridge && !mode.bridge.chatReaders)) return null
  return createElement(ChatView, {
    useSession: props.useSession,
    useInput: props.useInput,
    chatReaders: Boolean(mode.chatReaders ?? mode.bridge?.chatReaders),
  })
}
