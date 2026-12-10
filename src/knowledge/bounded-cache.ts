/**
 * Bounded cache pruning for view-time PDF data. Entries carry the time they
 * were last used; a cache keeps the newest entries under both a count and a
 * byte budget and drops anything older than the TTL.
 * @module dsh-knowledge/knowledge/bounded-cache
 */

export interface CacheEntry {
  at: number
}

export interface CacheLimits {
  readonly maxEntries: number
  readonly maxBytes: number
  readonly ttlMs: number
  readonly now?: number
}

/** Drop expired and least-recently-used entries until the cache fits both budgets. */
export function pruneBoundedCache<T extends CacheEntry>(
  map: Map<string, T>,
  sizeOf: (value: T) => number,
  limits: CacheLimits,
): void {
  const now = limits.now ?? Date.now()
  for (const [key, value] of map) {
    if (now - value.at > limits.ttlMs) map.delete(key)
  }
  let bytes = 0
  for (const value of map.values()) bytes += Math.max(0, sizeOf(value))
  if (map.size <= limits.maxEntries && bytes <= limits.maxBytes) return
  const oldest = [...map.entries()].sort((left, right) => left[1].at - right[1].at)
  for (const [key, value] of oldest) {
    if (map.size <= limits.maxEntries && bytes <= limits.maxBytes) break
    map.delete(key)
    bytes -= Math.max(0, sizeOf(value))
  }
}
