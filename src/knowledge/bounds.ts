import { InvalidRequestError } from './service-errors.js'

export function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** All account controls must round-trip through SQLite and JS numbers. */
export function storageLimitBytes(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || value < 0 || value > Number.MAX_SAFE_INTEGER || !Number.isFinite(value)) {
    throw new InvalidRequestError(`storageLimitBytes must be between 0 and ${Number.MAX_SAFE_INTEGER}, or null`)
  }
  return Math.floor(value)
}
