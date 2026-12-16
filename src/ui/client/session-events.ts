// No token or account identifier leaves the HttpOnly cookie boundary.
const channel = 'dsh-knowledge-session'
type SessionChange = 'clear' | 'refresh'

export function sessionChanged(change: SessionChange, response?: Response): void {
  if (typeof window === 'undefined') return
  const gateway = response?.headers?.get?.('x-knowledge-gateway') === '1'
  window.dispatchEvent(new CustomEvent(channel, { detail: change }))
  if (gateway) window.dispatchEvent(new Event(channel + '-workspace'))
  try {
    window.localStorage.setItem(channel, change + (gateway ? ':workspace:' : ':') + (globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2)))
  } catch { /* Same-window tabs are still notified in storage-restricted browsers. */ }
}

export function watchSession(listener: (change: SessionChange) => void): () => void {
  const local = (event: Event) => listener((event as CustomEvent<SessionChange>).detail)
  const other = (event: StorageEvent) => {
    if (event.key === channel) listener(event.newValue?.startsWith('refresh:') ? 'refresh' : 'clear')
  }
  window.addEventListener(channel, local)
  window.addEventListener('storage', other)
  return () => {
    window.removeEventListener(channel, local)
    window.removeEventListener('storage', other)
  }
}

export function checkSession(response: Response): void {
  if (response.status === 401) sessionChanged('clear', response)
}

// Mounted by the Harness shell only. Navigating through the KB replaces the
// previous employee's chat UI before admitting another workspace.
export function watchWorkspace(replace = () => window.location.replace('/knowledge/?next=chat')): () => void {
  const other = (event: StorageEvent) => {
    if (event.key === channel && /^(clear|refresh):workspace:/.test(event.newValue ?? '')) replace()
  }
  window.addEventListener(channel + '-workspace', replace)
  window.addEventListener('storage', other)
  return () => {
    window.removeEventListener(channel + '-workspace', replace)
    window.removeEventListener('storage', other)
  }
}
