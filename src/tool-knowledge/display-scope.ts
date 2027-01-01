import { estimateContextTokens } from '../knowledge/context-protocol.js'

type Count = (text: string) => number
let current: Count | undefined

export function activeDisplayCounter(): Count | undefined { return current }

/**
 * Synchronous formatting only. Keep exact costs for whole strings in the
 * current projection. No cross-turn text, asynchronous work, or summed BPEs.
 */
export function measureDisplay<T>(counter: Count | undefined, render: () => T): T {
  const outer = current
  if (!counter) current = estimateContextTokens
  else {
    const sizes = new Map<string, number>()
    let remaining = 65_536
    current = text => {
      const found = sizes.get(text)
      if (found !== undefined) return found
      const n = counter(text)
      if (sizes.size < 128 && text.length <= remaining) {
        sizes.set(text, n)
        remaining -= text.length
      }
      return n
    }
  }
  try { return render() } finally { current = outer }
}
