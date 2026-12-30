import { randomBytes } from 'node:crypto'
import type { AuthService } from './service.js'
import { singleCookieValue, type SessionUser } from './session.js'

export const CHAT_PROMPT_PATH = '/api/session/prompt'
const cookieName = 'dsh_kb_chat_reader'
const ttlMs = 5 * 60_000
export const chatReaderPattern = /^[A-Za-z0-9_-]{43}$/
export const splitChatReaderRequired = () => process.env.DSH_KNOWLEDGE_REQUIRE_READER === '1'
export const splitChatReaderEnabled = () => splitChatReaderRequired() || process.env.DSH_KNOWLEDGE_CHAT_READERS === '1'

export interface ChatReader {
  readonly user: SessionUser
  readonly signal: AbortSignal
}

interface Ticket extends ChatReader {
  readonly expiresAt: number
}

/** Instance-owned because the KB and tool plugin can load from separate bundles. */
export class ChatReaderRegistry {
  private readonly tickets = new Map<string, Ticket>()
  private readonly latest = new WeakMap<AbortSignal, { token: string; expiresAt: number }>()

  issue(user: SessionUser, signal: AbortSignal): { token: string; maxAge: number } | undefined {
    const now = Date.now()
    for (const [id, record] of this.tickets) {
      if (record.expiresAt <= now || record.signal.aborted) this.tickets.delete(id)
    }
    const previous = this.latest.get(signal)
    if (previous && previous.expiresAt - now >= ttlMs / 2) {
      return { token: previous.token, maxAge: Math.floor((previous.expiresAt - now) / 1000) }
    }
    if (this.tickets.size >= 4096) return
    const token = randomBytes(32).toString('base64url')
    const expiresAt = now + ttlMs
    this.tickets.set(token, { user, signal, expiresAt })
    this.latest.set(signal, { token, expiresAt })
    return { token, maxAge: ttlMs / 1000 }
  }

  get(token: string): ChatReader | undefined {
    const record = this.tickets.get(token)
    if (!record || record.expiresAt <= Date.now() || record.signal.aborted) {
      this.tickets.delete(token)
      return
    }
    return record
  }
}

export function chatReaderCookie(auth: AuthService, sessionToken: string | undefined, secure: boolean): string {
  const user = auth.userForToken(sessionToken)
  const signal = auth.tokenSignal(sessionToken)
  const credential = user?.permissions.includes('read') && signal && !signal.aborted ? auth.chatReaders.issue(user, signal) : undefined
  const https = secure || process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.startsWith('https://')
  return [
    `${cookieName}=${credential?.token ?? ''}`, `Path=${CHAT_PROMPT_PATH}`, 'HttpOnly', 'SameSite=Strict',
    ...(https ? ['Secure'] : []), `Max-Age=${credential?.maxAge ?? 0}`,
  ].join('; ')
}

export function promptReaderCookie(header: string | undefined): string | undefined {
  const token = singleCookieValue(header, cookieName)
  return chatReaderPattern.test(token ?? '') ? token : undefined
}

export function verifyChatReader(auth: AuthService, token: string): ChatReader | undefined {
  if (!splitChatReaderEnabled() || auth.mode() === 'none') return
  const record = auth.chatReaders.get(token)
  if (record && auth.sessionActive(record.user)) return record
}
