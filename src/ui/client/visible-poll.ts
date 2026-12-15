/**
 * Schedule the next request only after this one settles. Hide/dispose cancels
 * both the timer and the active request. A visibility change always resyncs.
 * Return null to sleep until the next visibility change.
 */
export function startVisiblePoll(
  poll: (signal: AbortSignal) => Promise<number | null>,
  initialDelay = 0,
): () => void {
  let request: AbortController | undefined
  let timer: number | undefined

  const stop = (): void => {
    window.clearTimeout(timer)
    request?.abort()
    request = undefined
  }
  const tick = async (): Promise<void> => {
    request = new AbortController()
    const { signal } = request
    const delay = await poll(signal)
    if (signal.aborted) return
    request = undefined
    if (delay !== null) timer = window.setTimeout(() => { void tick() }, delay)
  }
  const sync = (): void => {
    stop()
    if (!document.hidden) void tick()
  }
  document.addEventListener('visibilitychange', sync)
  if (!document.hidden) {
    if (initialDelay === 0) void tick()
    else timer = window.setTimeout(() => { void tick() }, initialDelay)
  }
  return () => {
    document.removeEventListener('visibilitychange', sync)
    stop()
  }
}
