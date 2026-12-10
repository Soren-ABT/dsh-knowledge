/**
 * Local admin credentials: a scrypt hash with constant-time verification.
 * The hash is persisted in the knowledge domain's global slot; the password
 * itself is never stored, logged or sent anywhere.
 * @module dsh-knowledge/knowledge/auth/local
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/** scrypt cost parameters (N=2^14 ≈ 16 MiB, fast enough for an interactive login). */
const PARAMS = { N: 16_384, r: 8, p: 1, keylen: 32 }
export const MIN_PASSWORD_LENGTH = 10
export const MAX_PASSWORD_LENGTH = 1024

/** Hash one admin password into `scrypt$N$r$p$salt$hash` (base64url). */
/** Validate password shape before any expensive hashing or token check. */
export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The admin password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  }
  if (password.length > MAX_PASSWORD_LENGTH || /[\r\n\0]/.test(password)) {
    throw new Error('The admin password is too long or contains control characters')
  }
}

export function hashPassword(password: string): string {
  validatePassword(password)
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p })
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

/** Verify a password against a stored hash. Malformed input fails closed. */
export function verifyPassword(password: string, stored: string): boolean {
  try {
    if (typeof stored !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false
    const [scheme, N, r, p, salt, hash] = stored.split('$')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const expected = Buffer.from(hash, 'base64url')
    if (expected.length === 0) return false
    const actual = scryptSync(password, Buffer.from(salt, 'base64url'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p),
    })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
