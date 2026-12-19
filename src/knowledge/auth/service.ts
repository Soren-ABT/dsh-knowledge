/**
 * Authentication service: mode selection, first-run/local-admin setup, AD
 * sign-in, in-memory sessions and permission checks.
 *
 * Sessions and Kerberos ticket caches are process-local by design. Restarting
 * the Harness invalidates every AD session (its ticket cache dies with the
 * process); the local admin password hash is the only durable credential.
 * @module dsh-knowledge/knowledge/auth/service
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Config } from '../config.js'
import type { Store } from '../store.js'
import type { AuthMode } from '../types.js'
import {
  ALL_PERMISSIONS,
  canConfigure,
  publicUser,
  SessionRegistry,
  tokenFromCookie,
  type AuthStatus,
  type Permission,
  type SessionUser,
} from './session.js'
import { ChatReaderRegistry } from './chat-reader.js'
import { MockAdBackend, SambaAdBackend, type AdBackend } from './ad.js'
import { hashPassword, validatePassword, verifyPassword } from './local.js'
import { EMPTY_POLICY, loadPolicy, permissionsFor, policyGroups, type GroupPolicy } from './policy.js'

/** Local-admin sessions: long enough for a workday, refreshed by signing in. */
const LOCAL_SESSION_MS = 8 * 60 * 60_000
const LOGIN_WINDOW_MS = 60_000
const MAX_LOGIN_FAILURES = 10

export interface AuthLogger {
  warn(message: string): void
  error(message: string): void
}

export interface AuthDeps {
  store: () => Store | undefined
  config: () => Config
  logger: AuthLogger
}

export interface LoginResult {
  readonly token: string
  readonly expiresAt: number
  readonly user: SessionUser
  /** Session lifetime for the cookie's Max-Age. */
  readonly maxAgeSeconds: number
}

/** Operator-supplied AD settings file (`adConfigPath`). */
export interface AdFileConfig {
  realm: string
  domainController: string
  groupPolicyFile?: string
  sessionMinutes?: number
  /** Administrator-pinned legacy UPN account IDs keyed by immutable object SID. */
  legacyAccountIds?: Record<string, string>
  kinitPath?: string
  pythonPath?: string
  workerPath?: string
  timeoutMs?: number
}

/** An HTTP-level authentication failure mapped to a status + stable code. */
export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

export class AuthService {
  readonly chatReaders = new ChatReaderRegistry()
  private readonly legacyIds = new Map<string, string>()
  private readonly retiring = new Set<Promise<void>>()
  private readonly sessions = new SessionRegistry(({ user }) => {
    if (!user.ticket || !this.ad) return
    const task = this.ad.dispose(user.ticket).catch(() => {
      this.deps.logger.warn('knowledge: could not remove a retired Kerberos ticket cache')
    })
    this.retiring.add(task)
    void task.finally(() => this.retiring.delete(task))
  })
  private ad: AdBackend | undefined
  private policy: GroupPolicy = EMPTY_POLICY
  private adSessionMinutes = 10
  private ready = false
  private initError: string | undefined
  private setupToken: string | undefined
  private timer: NodeJS.Timeout | undefined
  private closing = false
  private readonly pendingLogins = new Set<Promise<LoginResult>>()
  private activeLogins = 0
  private readonly failures = new Map<string, { count: number; until: number }>()

  constructor(private readonly deps: AuthDeps) {}

  get usesDirectorySids(): boolean {
    return this.ad?.identity !== undefined
  }

  /** Resolve the deployment auth mode; the schema fills `none`, but tests
   *  construct partial config literals. */
  mode(): AuthMode {
    return this.deps.config().authMode ?? 'none'
  }

  get backend(): AdBackend | undefined {
    return this.ad
  }

  get groupPolicy(): GroupPolicy {
    return this.policy
  }

  get unavailableReason(): string | undefined {
    return this.initError
  }

  /** Load the AD backend and group policy. Failure leaves the service alive
   *  (so the panel can explain the problem) but every AD sign-in fails closed. */
  async initialize(): Promise<void> {
    if (this.ready || this.closing) return
    this.ready = true
    if (this.mode() !== 'none') {
      this.timer = setInterval(() => this.sweep(), 30_000)
      this.timer.unref()
    }
    if (this.mode() === 'local') {
      this.printSetupTokenIfNeeded()
      return
    }
    if (this.mode() !== 'ad') return
    const config = this.deps.config()
    let adFile: AdFileConfig | undefined
    try {
      if ((config.adBackend ?? 'samba') === 'mock') {
        const file = (config.adMockFile ?? '').trim()
        if (file === '') throw new Error('adBackend is "mock" but adMockFile is empty')
        const backend = await MockAdBackend.load(file)
        this.policy = await this.loadPolicyFile(config.adGroupPolicyFile)
        this.ad = backend
        return
      }
      const path = (config.adConfigPath ?? '').trim()
      if (path === '') throw new Error('authMode is "ad" but adConfigPath is empty')
      adFile = JSON.parse(await readFile(path, 'utf8')) as AdFileConfig
      if (typeof adFile.realm !== 'string' || adFile.realm.trim() === '') throw new Error('AD config requires a realm')
      if (typeof adFile.domainController !== 'string' || adFile.domainController.trim() === '') {
        throw new Error('AD config requires a domainController')
      }
      this.policy = await this.loadPolicyFile(config.adGroupPolicyFile || adFile.groupPolicyFile)
      this.adSessionMinutes = clampMinutes(adFile.sessionMinutes)
      const aliases = adFile.legacyAccountIds ?? {}
      if (typeof aliases !== 'object' || Array.isArray(aliases)) throw new Error('Expected a SID to account ID map')
      const assigned = new Set<string>()
      for (const [key, value] of Object.entries(aliases)) {
        const sid = key.toUpperCase()
        const id = typeof value === 'string' ? value.toLowerCase() : ''
        if (!/^S-1-5-21-(?:\d+-){3}\d+$/.test(sid) || !/^[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+$/.test(id)
          || assigned.has(id) || this.legacyIds.has(sid)) throw new Error('Invalid or duplicate legacy account binding')
        this.legacyIds.set(sid, id)
        assigned.add(id)
      }
      this.ad = new SambaAdBackend({
        realm: adFile.realm.trim(),
        domainController: adFile.domainController.trim(),
        policyGroups: policyGroups(this.policy),
        ...(adFile.kinitPath !== undefined ? { kinitPath: adFile.kinitPath } : {}),
        ...(adFile.pythonPath !== undefined ? { pythonPath: adFile.pythonPath } : {}),
        ...(adFile.workerPath !== undefined ? { workerPath: adFile.workerPath } : {}),
        ...(adFile.timeoutMs !== undefined ? { timeoutMs: adFile.timeoutMs } : {}),
        ticketLifetimeMinutes: this.adSessionMinutes,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.initError = message
      this.deps.logger.error(`knowledge: AD authentication is unavailable: ${message}`)
    }
  }

  private async loadPolicyFile(path: string | undefined): Promise<GroupPolicy> {
    const file = (path ?? '').trim()
    if (file === '') return EMPTY_POLICY
    return await loadPolicy(file)
  }

  /** Resolve the caller from the session cookie (or the trusted local admin). */
  authenticate(req: { headers: { cookie?: string } }): SessionUser | undefined {
    if (this.mode() === 'none') return this.localAdminUser()
    return this.userForToken(tokenFromCookie(req.headers.cookie))
  }

  /** Workspace routing must expire with the exact KB session that opened it. */
  requestExpiry(req: { headers: { cookie?: string } }): number | undefined {
    return this.sessions.get(tokenFromCookie(req.headers.cookie))?.expiresAt
  }

  requestSignal(req: { headers: { cookie?: string } }): AbortSignal | undefined {
    if (this.mode() === 'none') return undefined
    return this.tokenSignal(tokenFromCookie(req.headers.cookie))
  }

  tokenSignal(token: string | undefined): AbortSignal | undefined {
    return this.sessions.get(token)?.lifetime.signal
  }

  activeUser(id: string): SessionUser | undefined {
    return this.accountDisabled(id) ? undefined : this.sessions.currentUser(id)
  }

  sessionSignal(user: SessionUser): AbortSignal {
    const signal = !this.accountDisabled(user.id) && this.sessions.userSignal(user)
    return signal || AbortSignal.abort(new AuthError(401, 'unauthorized', 'Session ended'))
  }

  sessionActive(user: SessionUser): boolean {
    return this.sessions.hasUser(user) && !this.accountDisabled(user.id)
  }

  /** Resolve a raw session token (internal callers/tests). */
  userForToken(token: string | undefined): SessionUser | undefined {
    const user = this.sessions.get(token)?.user
    if (user && this.accountDisabled(user.id)) {
      this.revokeUser(user.id)
      return undefined
    }
    return user
  }

  authStatus(req: { headers: { cookie?: string } }): AuthStatus {
    if (this.mode() === 'none') {
      const user = this.localAdminUser()
      return { mode: 'none', signedIn: true, user: publicUser(user), canConfigure: true, bootstrap: false }
    }
    const user = this.authenticate(req)
    const bootstrap = this.mode() === 'local' && this.adminHash() === undefined
    if (bootstrap) this.printSetupTokenIfNeeded()
    return {
      mode: this.mode(),
      signedIn: user !== undefined,
      ...(user !== undefined ? { user: publicUser(user) } : {}),
      canConfigure: user !== undefined && canConfigure(user),
      bootstrap,
    }
  }

  requireUser(req: { headers: { cookie?: string } }): SessionUser {
    const user = this.authenticate(req)
    if (user === undefined) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
    return user
  }

  requirePermission(req: { headers: { cookie?: string } }, permission: Permission): SessionUser {
    const user = this.requireUser(req)
    if (this.mode() === 'none') return user
    if (!user.permissions.includes(permission)) {
      throw new AuthError(403, 'forbidden', `Your account lacks the "${permission}" permission`)
    }
    return user
  }

  /** Sign a user in. Returns a cookie token; the caller sets the header. */
  async login(username: string, password: string, peer = ''): Promise<LoginResult> {
    this.assertOpen()
    const mode = this.mode()
    if (mode === 'none') throw new AuthError(400, 'auth_disabled', 'Authentication is disabled on this reader')
    // Local mode has exactly one account and ignores the submitted username;
    // keying the limiter on that ignored value would let a caller rotate
    // usernames to get an unlimited password-guessing budget.
    const throttleUser = mode === 'local' ? '' : username.trim().toLowerCase().split('@')[0] ?? ''
    // Reserve before starting kinit. Concurrent guesses and usernames rotated
    // by one peer must consume the same finite budgets as serial attempts.
    this.reserveLogin(throttleUser, peer)
    this.activeLogins++
    const pending = this.performLogin(username, password, mode)
    this.pendingLogins.add(pending)
    try {
      const result = await pending
      this.assertOpen()
      this.failures.delete('user:' + throttleUser)
      const source = this.failures.get('peer:' + peer)
      if (source && --source.count <= 0) this.failures.delete('peer:' + peer)
      this.recordAuth(result.user.id, true, 'login')
      return result
    } catch (error) {
      // Only record stable outcome codes. Directory errors can include
      // operational details that do not belong in the sign-in history.
      const account = mode === 'local' ? 'local-admin' : throttleUser || 'unknown'
      const detail = error instanceof AuthError && /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'auth_unavailable'
      this.recordAuth(account, false, detail)
      throw error
    } finally {
      this.pendingLogins.delete(pending)
      this.activeLogins--
    }
  }

  private async performLogin(username: string, password: string, mode: 'local' | 'ad'): Promise<LoginResult> {
    let user: SessionUser
    let maxAgeSeconds: number
    if (mode === 'local') {
      const stored = this.adminHash()
      if (stored === undefined) {
        throw new AuthError(409, 'password_required', 'Set the admin password before signing in')
      }
      if (!verifyPassword(String(password ?? ''), stored)) {
        throw new AuthError(401, 'invalid_credentials', 'Incorrect password')
      }
      user = this.localAdminUser()
      if (this.accountDisabled(user.id)) {
        throw new AuthError(403, 'account_disabled', 'Your account is disabled by an administrator')
      }
      maxAgeSeconds = Math.floor(LOCAL_SESSION_MS / 1_000)
    } else {
      if (this.ad === undefined) {
        throw new AuthError(503, 'auth_unavailable', 'Active Directory is not available on this reader')
      }
      let result: { principal: string; ticket: string }
      try {
        result = await this.ad.login(username, password)
      } catch {
        throw new AuthError(401, 'invalid_credentials', 'Domain sign-in failed')
      }
      const ticket = result.ticket
      const checkTicket = async () => {
        if (this.closing) {
          await this.ad!.dispose(ticket).catch(() => undefined)
          this.assertOpen()
        }
      }
      if (this.closing) await checkTicket()
      let groups: string[]
      let directory: SessionUser['directory']
      try {
        // One sealed LDAP lookup supplies policy membership and the effective
        // SID intersection. Avoid a second bind and a lookup per domain group.
        if (this.ad.identity !== undefined) {
          const { groups: matched, userSid, groupSids } = await this.ad.identity(ticket)
          groups = matched
          directory = { userSid, groupSids }
        } else {
          const matched = await this.ad.groups(ticket)
          groups = [...new Set([...matched, ...(await this.ad.memberGroups?.(ticket) ?? [])])]
        }
      } catch {
        // A reachable KDC but an unavailable LDAP/group service is an outage,
        // not a wrong password. Fail closed either way.
        await this.ad.dispose(ticket).catch(() => undefined)
        throw new AuthError(503, 'auth_unavailable', 'AD group membership could not be resolved')
      }
      if (this.closing) await checkTicket()
      const permissions = permissionsFor(groups, this.policy)
      if (permissions.length === 0) {
        await this.ad.dispose(ticket).catch(() => undefined)
        throw new AuthError(403, 'no_permissions', 'Your account is not in a Knowledge group')
      }
      // Neither the supplied login spelling nor a reassigned UPN may select
      // another account's controls, quota, usage history or private bases.
      const sid = directory?.userSid.toUpperCase()
      const accountId = sid === undefined ? result.principal.toLowerCase()
        : this.legacyIds.get(sid) ?? 'ad-' + createHash('sha256').update(sid).digest('hex')
      if (this.accountDisabled(accountId)) {
        await this.ad.dispose(ticket).catch(() => undefined)
        throw new AuthError(403, 'account_disabled', 'Your account is disabled by an administrator')
      }
      user = {
        id: accountId,
        name: result.principal,
        kind: 'ad',
        groups,
        permissions,
        ticket,
        ...(directory === undefined ? {} : { directory }),
      }
      maxAgeSeconds = this.adSessionMinutes * 60
    }
    const ttlMs = maxAgeSeconds * 1_000
    const record = this.sessions.create(user, ttlMs)
    return { token: record.token, expiresAt: record.expiresAt, user, maxAgeSeconds }
  }

  /** A disabled account loses its sessions and cannot sign in again. */
  private accountDisabled(userId: string): boolean {
    return this.deps.store()?.managedUser(userId)?.disabled === true
  }

  /** Remove tokens synchronously, even when destroying ticket files takes time. */
  revokeUser(userId: string): void { this.sessions.revoke(userId) }

  async logout(token: string | undefined): Promise<boolean> {
    const record = this.sessions.delete(token)
    if (record === undefined) return false
    await Promise.all(this.retiring)
    return true
  }

  /**
   * Set/replace the local admin password. First-run setup is allowed without a
   * session; later changes need an existing session with `settings`.
   */
  /** First-run bootstrap requires an out-of-band token printed to the log. */
  private printSetupTokenIfNeeded(): void {
    if (this.deps.store()?.getAdminPasswordHash() !== undefined) return
    if (this.setupToken === undefined) {
      this.setupToken = randomBytes(18).toString('base64url')
      this.deps.logger.warn(`knowledge: first-run admin setup token: ${this.setupToken}`)
    }
  }

  bootstrapToken(): string | undefined {
    return this.setupToken
  }

  setupTokenMatches(candidate: string | undefined): boolean {
    const expected = this.setupToken
    if (expected === undefined || candidate === undefined) return false
    const a = Buffer.from(expected)
    const b = Buffer.from(candidate)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  private passwordWrites: Promise<void> = Promise.resolve()

  setAdminPassword(password: string, actor?: SessionUser, setupToken?: string): Promise<SessionUser> {
    // Authentication and persistence form one operation. A later request
    // must see the spent bootstrap token or the revoked previous session.
    const write = this.passwordWrites.then(() => this.writePassword(password, actor, setupToken))
    this.passwordWrites = write.then(() => {}, () => {})
    return write
  }

  private async writePassword(password: string, actor?: SessionUser, setupToken?: string): Promise<SessionUser> {
    this.assertOpen()
    if (this.mode() !== 'local') throw new AuthError(400, 'auth_disabled', 'The admin password is only used in local mode')
    const store = this.deps.store()
    if (store === undefined) throw new AuthError(503, 'storage_unavailable', 'Knowledge storage is unavailable')
    const existing = store.getAdminPasswordHash()
    if (existing !== undefined && (actor?.kind !== 'local' || !actor.permissions.includes('settings') || !this.sessionActive(actor))) {
      throw new AuthError(403, 'forbidden', 'Sign in as the administrator to change the password')
    }
    try {
      validatePassword(String(password ?? ''))
    } catch (error) {
      throw new AuthError(400, 'invalid_request', error instanceof Error ? error.message : String(error))
    }
    if (existing === undefined && !this.setupTokenMatches(setupToken)) {
      throw new AuthError(403, 'setup_token_required', 'first-run setup requires the token printed to the service log')
    }
    let hash: string
    try {
      hash = hashPassword(String(password ?? ''))
    } catch (error) {
      throw new AuthError(400, 'invalid_request', error instanceof Error ? error.message : String(error))
    }
    await store.setAdminPasswordHash(hash)
    this.revokeUser(this.localAdminUser().id)
    if (existing === undefined) {
      // The one-time token is spent once the password exists.
      this.setupToken = undefined
      // First-run setup signs the operator in immediately.
      return this.localAdminUser()
    }
    return actor ?? this.localAdminUser()
  }

  /** Current group policy, for a `policy`-permission admin view. */
  policySnapshot(): { groups: GroupPolicy } {
    return { groups: this.policy }
  }

  /** Start a session for a user after a successful non-login action. */
  createSession(user: SessionUser, maxAgeSeconds: number): LoginResult {
    this.assertOpen()
    const record = this.sessions.create(user, maxAgeSeconds * 1_000)
    return { token: record.token, expiresAt: record.expiresAt, user, maxAgeSeconds }
  }

  private assertOpen(): void {
    if (this.closing) throw new AuthError(503, 'auth_unavailable', 'Knowledge authentication is shutting down')
  }

  async dispose(): Promise<void> {
    this.closing = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.sessions.clear()
    await Promise.allSettled(this.pendingLogins)
    await Promise.all(this.retiring)
  }

  private sweep(): void {
    this.sessions.sweep()
    const now = Date.now()
    for (const [key, entry] of this.failures) if (entry.until <= now) this.failures.delete(key)
  }

  private localAdminUser(): SessionUser {
    return {
      id: 'local-admin',
      name: 'Local admin',
      kind: 'local',
      groups: [],
      permissions: [...ALL_PERMISSIONS],
    }
  }

  private adminHash(): string | undefined {
    return this.deps.store()?.getAdminPasswordHash()
  }

  private reserveLogin(username: string, peer: string): void {
    const reject = (): never => { throw new AuthError(429, 'rate_limited', 'Too many sign-in attempts. Try again in a minute.') }
    if (this.activeLogins >= MAX_LOGIN_FAILURES || username.length > 512 || peer.length > 512) reject()
    const now = Date.now()
    const keys = new Map([['user:' + username, MAX_LOGIN_FAILURES], ['peer:' + peer, 3 * MAX_LOGIN_FAILURES]])
    let additions = 0
    for (const [key, limit] of keys) {
      const entry = this.failures.get(key)
      if (!entry) additions++
      else if (entry.until > now && entry.count >= limit) reject()
    }
    // The periodic sweep reclaims expired slots. Never evict another live
    // account's throttle to make room for a rotating set of guesses.
    if (this.failures.size + additions > 10_000) reject()
    for (const key of keys.keys()) {
      const entry = this.failures.get(key)
      this.failures.set(key, entry && entry.until > now
        ? { count: entry.count + 1, until: entry.until }
        : { count: 1, until: now + LOGIN_WINDOW_MS })
    }
  }

  /** Best-effort audit trail; a storage failure must never block sign-in. */
  private recordAuth(userId: string, ok: boolean, detail: string): void {
    try {
      this.deps.store()?.recordAuthEvent({ userId: userId.slice(0, 256).replace(/\p{Cc}/gu, ''), kind: 'login', ok, detail, at: Date.now() })
    } catch { /* audit is best-effort */ }
  }

}

function clampMinutes(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 10
  return Math.min(60, Math.max(1, Math.trunc(value)))
}
