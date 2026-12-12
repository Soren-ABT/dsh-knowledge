import { InvalidRequestError } from './service-errors.js'

export function assertSearchScope(baseId: unknown, baseIds: unknown): void {
  if (baseId === undefined) return
  if (baseIds !== undefined) throw new InvalidRequestError('use either baseId or baseIds')
  if (typeof baseId !== 'string' || !baseId.trim()) throw new InvalidRequestError('baseId must be a non-empty string')
}
