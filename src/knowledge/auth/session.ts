/**
 * Authentication vocabulary and the in-memory session registry.
 *
 * Sessions live only in this process. That is deliberate for Active Directory:
 * the Kerberos ticket of a signed-in user lives in a temporary credential
 * cache owned by the process, so a restart invalidates both the session and the
 * ticket. Local-admin sessions are also per-process (restart refreshes them);
 * the admin password hash is durable.
 * @module dsh-knowledge/knowledge/auth/session
 */

import { randomBytes } from 'node:crypto'
import type { AuthMode } from '../types.js'

export type Permission = 'read' | 'settings' | 'sync' | 'models' | 'policy'
export const ALL_PERMISSIONS: readonly Permission[] = ['read', 'settings', 'sync', 'models', 'policy']

/** One authenticated principal. `ticket` is an internal credential cache path
 *  or mock token and is never serialized to the browser. */
export interface SessionUser {
  readonly id: string
  readonly name: string
  readonly kind: 'local' | 'ad'
  readonly groups: readonly string[]
  readonly permissions: readonly Permission[]
  readonly ticket?: string
  /** Verified Kerberos identity. Never included in publicUser(). */
  readonly directory?: { readonly userSid: string; readonly groupSids: readonly string[] }
}

/** Browser-safe projection of a session user. */
export interface PublicSessionUser {
  readonly id: string
  readonly name: string
  readonly kind: 'local' | 'ad'
  readonly groups: readonly string[]
  readonly permissions: readonly Permission[]
}

export interface AuthStatus {
  readonly mode: AuthMode
  readonly signedIn: boolean
  readonly user?: PublicSessionUser
  readonly canConfigure: boolean
  /** `local` mode before the first admin password has been set. */
  readonly bootstrap: boolean
}

export function publicUser(user: SessionUser): PublicSessionUser {
  return {
    id: user.id,
    name: user.name,
    kind: user.kind,
    groups: [...user.groups],
    permissions: [...user.permissions],
  }
}

export function canConfigure(user: SessionUser): boolean {
  return user.permissions.includes('settings')
}

export const SESSION_COOKIE = 'dsh_kb_session'

interface SessionRecord {
  readonly lifetime: AbortController
  readonly expiryTimer: ReturnType<typeof setTimeout>
  readonly user: SessionUser
  readonly token: string
  readonly expiresAt: number
}

/** In-memory token → principal store with lazy expiry. */
export class SessionRegistry {
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(private readonly onRemove?: (record: SessionRecord) => void) {}

  create(user: SessionUser, ttlMs: number, now = Date.now()): SessionRecord {
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = randomBytes(32).toString('base64url')
      if (this.sessions.has(token)) continue
      const duration = Math.max(1_000, ttlMs)
      const lifetime = new AbortController()
      const expiryTimer = setTimeout(() => this.delete(token), Math.min(duration, 0x7fff_ffff))
      expiryTimer.unref()
      const record = { user, token, expiresAt: now + duration, lifetime, expiryTimer }
      this.sessions.set(token, record)
      // Bound the registry even under a pathological login loop.
      if (this.sessions.size > 2_048) {
        this.sweep(now)
        while (this.sessions.size > 2_048) this.delete(this.sessions.keys().next().value)
      }
      return record
    }
    throw new Error('could not allocate a session token')
  }

  currentUser(id: string, now = Date.now()): SessionUser | undefined {
    let latest: SessionUser | undefined
    for (const record of this.sessions.values()) if (record.user.id === id && record.expiresAt > now) latest = record.user
    return latest
  }

  userSignal(user: SessionUser, now = Date.now()): AbortSignal | undefined {
    for (const record of this.sessions.values()) if (record.user === user && record.expiresAt > now) return record.lifetime.signal
    return undefined
  }

  hasUser(user: SessionUser, now = Date.now()): boolean { return this.userSignal(user, now) !== undefined }

  get(token: string | undefined, now = Date.now()): SessionRecord | undefined {
    if (!token) return undefined
    const record = this.sessions.get(token)
    if (record === undefined) return undefined
    if (record.expiresAt <= now) {
      this.delete(token)
      return undefined
    }
    return record
  }

  delete(token: string | undefined): SessionRecord | undefined {
    if (!token) return undefined
    const record = this.sessions.get(token)
    if (record !== undefined) {
      this.sessions.delete(token)
      clearTimeout(record.expiryTimer)
      record.lifetime.abort(new DOMException('Session ended', 'AbortError'))
      this.onRemove?.(record)
    }
    return record
  }

  /** Remove and return every expired record. */
  sweep(now = Date.now()): SessionRecord[] {
    const expired: SessionRecord[] = []
    for (const [token, record] of this.sessions) {
      if (record.expiresAt <= now) {
        this.delete(token)
        expired.push(record)
      }
    }
    return expired
  }

  revoke(userId: string): void {
    for (const [token, record] of this.sessions) {
      if (record.user.id === userId) this.delete(token)
    }
  }

  clear(): SessionRecord[] {
    const all = [...this.sessions.values()]
    for (const record of all) this.delete(record.token)
    return all
  }

  get size(): number {
    return this.sessions.size
  }
}

/** Parse a Cookie header into a plain object. Malformed pairs are ignored. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (name === '') continue
    try {
      out[name] = decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      // A malformed percent escape in one cookie must not hide the others.
    }
  }
  return out
}

/** Build the Set-Cookie value. SameSite=Strict is the CSRF boundary; the
 *  cookie is HttpOnly so scripts cannot read the bearer token. `Secure` is set
 *  whenever the request arrived over TLS (directly or via a trusted local
 *  proxy) so the bearer token is never sent back over plain HTTP. */
export function sessionCookie(token: string, maxAgeSeconds: number, options: { secure?: boolean } = {}): string {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/knowledge',
    'HttpOnly',
    'SameSite=Strict',
    ...(options.secure === true ? ['Secure'] : []),
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  return attributes.join('; ')
}

/** Extract a security cookie only when it appears exactly once in the header. */
export function singleCookieValue(header: string | undefined, target: string): string | undefined {
  let found: string | undefined
  let count = 0
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (name !== target) continue
    count += 1
    if (count > 1) return undefined
    try {
      found = decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      return undefined
    }
  }
  return count === 1 ? found : undefined
}

export function tokenFromCookie(header: string | undefined): string | undefined {
  return singleCookieValue(header, SESSION_COOKIE)
}
