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

export function installReaderLayout() {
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
    clearTimeout(retry)
    current?.abort()
    const controller = current = new AbortController()
    try {
      const options = { cache: 'no-store', credentials: 'same-origin',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) } as const
      const mode = await fetch('/api/knowledge/research-mode', options)
      if (mode.status >= 500) throw Error('Harness warming up')
      const enabled = mode.ok && mode.headers.get('content-type')?.includes('application/json')
        && (await mode.json()).researchOnly === true
      if (!enabled) { if (current === controller) style.remove(); return }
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
    clearTimeout(retry)
    current?.abort()
    current = undefined
    style.remove()
    for (const name of ['dragover', 'drop', 'paste']) document.removeEventListener(name, blockFiles, true)
  }
}
