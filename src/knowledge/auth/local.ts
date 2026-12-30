/**
 * Local admin credentials: an asynchronous scrypt hash with constant-time
 * verification so login never blocks the Node event loop. The hash is persisted
 * in the knowledge domain's global slot; the password itself is never stored,
 * logged or sent anywhere.
 * @module dsh-knowledge/knowledge/auth/local
 */

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/** scrypt cost parameters (N=2^14 ≈ 16 MiB, fast enough for an interactive login). */
const PARAMS = { N: 16_384, r: 8, p: 1, keylen: 32 }
export const MIN_PASSWORD_LENGTH = 10
export const MAX_PASSWORD_LENGTH = 1024

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p }, (error, derivedKey) => {
      if (error !== null) reject(error)
      else resolve(derivedKey)
    })
  })
}

/** Validate password shape before any expensive hashing or token check. */
export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The admin password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  }
  if (password.length > MAX_PASSWORD_LENGTH || /[\r\n\0]/.test(password)) {
    throw new Error('The admin password is too long or contains control characters')
  }
}

/** Hash one admin password into `scrypt$N$r$p$salt$hash` (base64url). */
export async function hashPassword(password: string): Promise<string> {
  validatePassword(password)
  const salt = randomBytes(16)
  const hash = await scryptAsync(password, salt)
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

/** Verify a password against a stored hash asynchronously. Malformed input fails closed. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    if (typeof stored !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false
    if (stored.length > 256) return false
    const [scheme, N, r, p, salt, hash, extra] = stored.split('$')
    if (extra !== undefined || scheme !== 'scrypt' || N !== String(PARAMS.N) || r !== String(PARAMS.r)
      || p !== String(PARAMS.p) || !salt || !hash) return false
    const expected = Buffer.from(hash, 'base64url')
    const decodedSalt = Buffer.from(salt, 'base64url')
    if (expected.length !== PARAMS.keylen || decodedSalt.length !== 16
      || expected.toString('base64url') !== hash || decodedSalt.toString('base64url') !== salt) return false
    const actual = await scryptAsync(password, decodedSalt)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
