import { watchSession } from './session-events.js'

// Keep the host editor, send/stop button, research credit card and keyboard
// handling. Scope to composer controls, never to the source viewer or admin UI.
const readerStyles = `
[data-composer-seat] div:has(>input[type=file][multiple]),
[data-composer-seat] div:has(>input[type=file][multiple]) + div > div:first-child,
[data-composer-seat] div:has(>button[aria-haspopup=menu]):not(:has([data-composer-overlay])):not(:has(input)) {
  display:none!important
}
[data-composer-seat] div:has(>input[type=file][multiple]) + div {margin-inline-start:auto}
`

export interface ClientMode {
  researchOnly: boolean
  chatReaders?: boolean
  bridge?: { publicOrigin: string; chatReaders: boolean }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Resolve once per plugin activation, before any management components mount.
// Only a reader profile behind the shared gateway has both APIs on this origin.
export async function clientMode(callerSignal?: AbortSignal): Promise<ClientMode> {
  // Registration can briefly race the tools plugin during a host reload or
  // server restart. Use bounded exponential backoff with cancellable timers.
  const timeout = AbortSignal.timeout(20_000)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  let mode: Response | undefined
  let notFound = 0
  for (const delay of [0, 250, 500, 1000, 2000, 4000, 4000, 4000]) {
    if (delay) await sleep(delay, signal)
    signal.throwIfAborted()
    mode = await fetch('/api/knowledge/research-mode', {
      cache: 'no-store', credentials: 'same-origin', signal,
    }).catch(() => undefined)
    if (signal.aborted) signal.throwIfAborted()
    if (mode && mode.status !== 404 && mode.status < 500) break
    if (mode?.status === 404 && ++notFound >= 2) break
  }
  if (!mode?.ok) throw Error('Knowledge profile unavailable')
  const { researchOnly, bridge, chatReaders } = await mode.json() as ClientMode
  if (bridge && (typeof bridge.chatReaders !== 'boolean' || new URL(bridge.publicOrigin).origin !== bridge.publicOrigin ||
      !(/^https:\/\//.test(bridge.publicOrigin) || /^http:\/\/127\.0\.0\.1:\d+$/.test(bridge.publicOrigin)))) {
    throw Error('Invalid knowledge origin')
  }
  return { researchOnly: researchOnly === true, bridge, ...(chatReaders === true && { chatReaders }) }
}

export function installReaderLayout(hasManagement: boolean) {
  const style = document.createElement('style')
  style.textContent = readerStyles
  const blockFiles = (event: Event) => {
    if (!style.isConnected || !(event.target instanceof Element) || !event.target.closest('[data-conversation-content]')) return
    const data = (event as ClipboardEvent).clipboardData ?? (event as DragEvent).dataTransfer
    if (data?.types.includes('Files')) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  for (const name of ['dragover', 'drop', 'paste']) document.addEventListener(name, blockFiles, true)
  let current: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  async function refresh() {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    current?.abort()
    const controller = current = new AbortController()
    try {
      const options = {
        cache: 'no-store', credentials: 'same-origin',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      } as const
      if (!hasManagement) { document.head.append(style); return }
      const response = await fetch('/knowledge/auth/status', options)
      if (!response.ok) throw Error('Reader status unavailable')
      const { value } = await response.json()
      if (current !== controller) return
      if (value?.canConfigure === false) document.head.append(style)
      else style.remove()
    } catch {
      if (current === controller) retry = setTimeout(refresh, 10_000)
    }
  }
  const stop = watchSession(() => { void refresh() })
  void refresh()
  return () => {
    stop()
    if (retry !== undefined) clearTimeout(retry)
    current?.abort()
    current = undefined
    style.remove()
    for (const name of ['dragover', 'drop', 'paste']) document.removeEventListener(name, blockFiles, true)
  }
}
