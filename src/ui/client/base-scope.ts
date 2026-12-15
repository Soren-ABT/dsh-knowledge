/**
 * Base-scope selection state for the knowledge invocation dropdown.
 *
 * Persisted scope encodes three states:
 * - `[]` / absent  → every base (default-all, back-compat)
 * - `null`         → explicitly none (fail closed, matches nothing)
 * - non-empty array → an allow-list of base ids
 */
export type BaseScope = string[] | null

/**
 * Compute the next saved scope when one base checkbox is toggled.
 *
 * Removing the last allow-list entry resolves to `null` (none), not `[]`
 * (all) — an empty allow-list must not bounce back to the default-all state.
 */
export function nextBaseScope(
  current: BaseScope,
  allIds: readonly string[],
  toggledId: string,
): BaseScope {
  if (!allIds.includes(toggledId)) return current
  if (current === null) return [toggledId]
  if (current.length === 0) {
    const rest = allIds.filter(id => id !== toggledId)
    return rest.length === 0 ? null : rest
  }
  const available = new Set(allIds)
  const selected = current.filter(id => available.has(id))
  if (selected.includes(toggledId)) {
    const rest = selected.filter(id => id !== toggledId)
    return rest.length === 0 ? null : rest
  }
  return [...selected, toggledId]
}
