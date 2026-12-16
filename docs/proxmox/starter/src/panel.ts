// Small, framework-independent boundary for a standalone shell and the DSH slot.
// Use the same real KnowledgePanel adapter in both. Never share a reader store.
export type PanelHost = {
  surface: 'standalone' | 'harness'
  session: string
  mount(options: { basePath: '/knowledge'; signal: AbortSignal }): () => void
  disposeReaderState(): void
}

export function openPanel(host: PanelHost): () => void {
  if (!host.session.trim()) throw new Error('Sign-in required')
  const lifetime = new AbortController()
  let unmount: () => void
  try {
    unmount = host.mount({ basePath: '/knowledge', signal: lifetime.signal })
  } catch (error) {
    lifetime.abort()
    host.disposeReaderState()
    throw error
  }
  return () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    try {
      unmount()
    } finally {
      host.disposeReaderState()
    }
  }
}
