import { InvalidRequestError } from './service-errors.js'

// Model tools may repeat the same restriction in both fields. An empty
// array or any different scope remains a conflict, never an implicit grant.
export function modelSearchScope(baseId?: string, baseIds?: string[]) {
  const redundant = Array.isArray(baseIds) && baseIds.length === 1 && baseIds[0] === baseId
  assertSearchScope(baseId, redundant ? undefined : baseIds)
  return baseId === undefined ? baseIds : [baseId]
}

export function assertSearchScope(baseId: unknown, baseIds: unknown): void {
  if (baseId === undefined) return
  if (baseIds !== undefined) throw new InvalidRequestError('use either baseId or baseIds')
  if (typeof baseId !== 'string' || !baseId.trim()) throw new InvalidRequestError('baseId must be a non-empty string')
}
