/**
 * Authentication unit tests: scrypt local admin, group policy, the mock AD
 * backend and the AuthService session lifecycle. No domain controller is
 * needed; the SMB path itself is covered by tests/acl.spec.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthError, AuthService } from '../src/knowledge/auth/service.js'
import { MockAdBackend, globMatch } from '../src/knowledge/auth/ad.js'
import { hashPassword, verifyPassword } from '../src/knowledge/auth/local.js'
import { SessionRegistry, sessionCookie } from '../src/knowledge/auth/session.js'
import { loadPolicy, permissionsFor, policyGroups } from '../src/knowledge/auth/policy.js'
import { openStore } from '../src/knowledge/store.js'
import type { Store } from '../src/knowledge/store.js'
import type { Config } from '../src/knowledge/config.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-auth-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function config(patch: Partial<Config>): Config {
  return { authMode: 'none', ...patch } as unknown as Config
}

async function authService(patch: Partial<Config>, store?: Store): Promise<{ service: AuthService; store: Store; setupToken: () => string }> {
  const backendStore = store ?? await openStore(undefined, { allowMemory: true })
  cleanups.push(() => backendStore.close())
  const messages: string[] = []
  const service = new AuthService({
    store: () => backendStore,
    config: () => config(patch),
    logger: { warn: (message: string) => { messages.push(message) }, error: () => undefined },
  })
  await service.initialize()
  return {
    service,
    store: backendStore,
    setupToken: () => {
      const line = messages.find(message => message.includes('first-run admin setup token:'))
      return line?.split('first-run admin setup token: ')[1]?.trim() ?? ''
    },
  }
}

describe('local admin password', () => {
  it('hashes with scrypt and verifies in constant time', () => {
    const hash = hashPassword('correct horse battery staple')
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/)
    expect(hash).not.toContain('correct horse')
    expect(verifyPassword('correct horse battery staple', hash)).toBe(true)
    expect(verifyPassword('wrong password', hash)).toBe(false)
    const fields = hash.split('$')
    const short = Buffer.from(fields[5]!, 'base64url').subarray(0, 1).toString('base64url')
    for (const bad of [hash + '$', hash + '=', hash.replace('$16384$', '$016384$'), [...fields.slice(0, 5), short].join('$')]) {
      expect(verifyPassword('correct horse battery staple', bad)).toBe(false)
    }
    expect(verifyPassword('x', 'not-a-hash')).toBe(false)
    expect(verifyPassword('x', 'scrypt$bad$0$0$$')).toBe(false)
  })

  it('rejects short passwords and control characters', () => {
    expect(() => hashPassword('short')).toThrow(/at least 10/)
    expect(() => hashPassword('long enough password\n')).toThrow(/control/)
  })
})

describe('group policy', () => {
  it('loads policy actions and resolves membership case-insensitively', async () => {
    const dir = await tempDir()
    const file = join(dir, 'policy.json')
    await writeFile(file, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Settings', 'S-1-5-21-1'],
      sync: [],
      models: ['KB-Models'],
      policy: ['KB-Policy'],
      ignored: ['nope'],
    }))
    const policy = await loadPolicy(file)
    expect(policy.read).toEqual(['KB-Readers'])
    expect((policy as unknown as Record<string, unknown>).ignored).toBeUndefined()
    expect(permissionsFor(['kb-readers', 'KB-Settings'], policy)).toEqual(['read', 'settings'])
    expect(permissionsFor(['KB-Readers', 'S-1-5-21-1', 'KB-Policy'], policy)).toEqual(['read', 'settings', 'policy'])
    expect(policyGroups(policy).sort()).toEqual(['KB-Models', 'KB-Policy', 'KB-Readers', 'KB-Settings', 'S-1-5-21-1'])
  })

  it('fails closed when the file is missing', async () => {
    await expect(loadPolicy('/nonexistent/policy.json')).rejects.toThrow(/Cannot read the group policy/)
  })
})

describe('mock AD backend', () => {
  it('matches `**` across separators and `*` within one segment', () => {
    expect(globMatch('**', 'Engineering/team/a.md')).toBe(true)
    expect(globMatch('Engineering/**', 'Engineering/team/a.md')).toBe(true)
    expect(globMatch('Engineering/*.md', 'Engineering/a.md')).toBe(true)
    expect(globMatch('Engineering/*.md', 'Engineering/team/a.md')).toBe(false)
    expect(globMatch('Engineering/**/a.md', 'Engineering/team/a.md')).toBe(true)
    expect(globMatch('HR/**', 'Engineering/a.md')).toBe(false)
  })

  it('signs users in, resolves groups and checks share paths', async () => {
    const dir = await tempDir()
    const file = join(dir, 'users.json')
    await writeFile(file, JSON.stringify({
      users: {
        alice: { password: 'alice-pw', groups: ['KB-Readers'], paths: ['Engineering/**'] },
        bob: { password: 'bob-pw', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    const ad = await MockAdBackend.load(file)
    const alice = await ad.login('alice@KB.EXAMPLE', 'alice-pw')
    expect(alice.principal).toBe('alice')
    expect(await ad.groups(alice.ticket)).toEqual(['KB-Readers'])
    const allowed = await ad.checkAccess(alice.ticket, [
      { server: 'dc1', share: 'Data', parts: ['Engineering', 'a.md'], directory: false, digest: 'a'.repeat(64) },
      { server: 'dc1', share: 'Data', parts: ['HR', 'salaries.md'], directory: false, digest: 'b'.repeat(64) },
    ])
    expect(allowed).toEqual([true, false])
    await expect(ad.login('alice@KB.EXAMPLE', 'wrong')).rejects.toThrow(/sign-in failed/)
    await expect(ad.login('nobody', 'x')).rejects.toThrow(/sign-in failed/)
    expect(await ad.checkAccess('mock:nobody', [{ server: 'dc1', share: 'Data', parts: ['x'], directory: false }]))
      .toEqual([false])
  })
})

describe('AuthService local mode', () => {
  it('serializes initial setup and rejects a queued change from a revoked session', async () => {
    const { service, store, setupToken } = await authService({ authMode: 'local' })
    const original = store.setAdminPasswordHash.bind(store)
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const save = vi.spyOn(store, 'setAdminPasswordHash').mockRejectedValueOnce(new Error('disk busy'))
      .mockImplementationOnce(async hash => { await blocked; await original(hash) })
    const token = setupToken()
    await expect(service.setAdminPassword('first password trial', undefined, token)).rejects.toThrow('disk busy')
    const first = service.setAdminPassword('second password trial', undefined, token)
    const second = service.setAdminPassword('third password trial', undefined, token)
    try { await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2)) } finally { release() }
    await first
    await expect(second).rejects.toMatchObject({ status: 403 })
    const { user } = await service.login('', 'second password trial')
    const changes = await Promise.allSettled(['replacement password one', 'replacement password two'].map(
      password => service.setAdminPassword(password, user)))
    expect(changes.map(item => item.status)).toEqual(['fulfilled', 'rejected'])
    expect(save).toHaveBeenCalledTimes(3)
    await expect(service.login('', 'replacement password one')).resolves.toHaveProperty('token')
  })

  it('bootstraps the password, signs in, grants all permissions and logs out', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    const req = { headers: {} }
    expect(service.authStatus(req)).toMatchObject({ mode: 'local', signedIn: false, bootstrap: true, canConfigure: false })
    await expect(service.login('', 'whatever')).rejects.toMatchObject({ code: 'password_required', status: 409 })
    await expect(service.setAdminPassword('a sufficiently long password')).rejects.toMatchObject({ code: 'setup_token_required' })
    await service.setAdminPassword('a sufficiently long password', undefined, setupToken())
    expect(service.authStatus(req).bootstrap).toBe(false)

    await expect(service.login('', 'wrong password')).rejects.toMatchObject({ code: 'invalid_credentials', status: 401 })
    const result = await service.login('', 'a sufficiently long password')
    expect(result.user.permissions).toEqual(['read', 'settings', 'sync', 'models', 'policy'])
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(service.userForToken(result.token)?.kind).toBe('local')

    const cookie = `dsh_kb_session=${result.token}`
    expect(service.authStatus({ headers: { cookie } })).toMatchObject({ signedIn: true, canConfigure: true })
    expect(service.requirePermission({ headers: { cookie } }, 'settings').id).toBe('local-admin')

    await service.logout(result.token)
    expect(service.userForToken(result.token)).toBeUndefined()
  })

  it('does not allow replacing an existing password without an authenticated admin', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    await service.setAdminPassword('a sufficiently long password', undefined, setupToken())
    await expect(service.setAdminPassword('another long password')).rejects.toMatchObject({ status: 403 })
    const admin = await service.login('', 'a sufficiently long password')
    await service.setAdminPassword('another long password', admin.user)
    expect(service.userForToken(admin.token)).toBeUndefined()
    await expect(service.login('', 'a sufficiently long password')).rejects.toMatchObject({ status: 401 })
    await expect(service.login('', 'another long password')).resolves.toBeDefined()
  })

  it('throttles repeated failures', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    await service.setAdminPassword('a sufficiently long password', undefined, setupToken())
    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(service.login('', 'bad password')).rejects.toMatchObject({ status: 401 })
    }
    await expect(service.login('', 'bad password')).rejects.toMatchObject({ status: 429 })
  })

  it('throttles rotating usernames, which local mode ignores', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    await service.setAdminPassword('a sufficiently long password', undefined, setupToken())
    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(service.login(`ignored-${attempt}`, 'bad password')).rejects.toMatchObject({ status: 401 })
    }
    // A fresh username must not buy a fresh guessing budget for the one account.
    await expect(service.login('ignored-final', 'bad password')).rejects.toMatchObject({ status: 429 })
  })

  it('clears the account-wide failure budget after a successful sign-in', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    await service.setAdminPassword('a sufficiently long password', undefined, setupToken())
    // Each failure increments both the peer key and the account-wide key. A
    // successful login must clear both, or the next attempt is throttled even
    // though it is the correct password from the same client.
    for (let attempt = 0; attempt < 9; attempt++) {
      await expect(service.login('', 'bad password', '10.0.0.7')).rejects.toMatchObject({ status: 401 })
    }
    await expect(service.login('', 'a sufficiently long password', '10.0.0.7')).resolves.toBeDefined()
    // One more failure reaches the account-wide threshold. Before the fix the
    // successful login left that counter at 9, so this failure made it 10 and
    // the correct password below was refused with 429.
    await expect(service.login('', 'bad password', '10.0.0.7')).rejects.toMatchObject({ status: 401 })
    await expect(service.login('', 'a sufficiently long password', '10.0.0.7')).resolves.toBeDefined()
  })

  it('only marks the session cookie Secure for TLS requests', () => {
    const plain = sessionCookie('token-value', 60)
    expect(plain).toContain('HttpOnly')
    expect(plain).toContain('SameSite=Strict')
    expect(plain).not.toContain('Secure')
    expect(sessionCookie('token-value', 60, { secure: true })).toContain('; Secure;')
    expect(sessionCookie('token-value', 0, { secure: true })).toContain('Max-Age=0')
  })
})

describe('AuthService AD mode', () => {
  async function adSetup(): Promise<{ service: AuthService; dir: string }> {
    const dir = await tempDir()
    const mock = join(dir, 'users.json')
    const policy = join(dir, 'policy.json')
    await writeFile(mock, JSON.stringify({
      users: {
        alice: { password: 'alice-pw', groups: ['KB-Readers'], paths: ['Engineering/**'] },
        bob: { password: 'bob-pw', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
        carol: { password: 'carol-pw', groups: ['Other-Group'], paths: ['**'] },
      },
    }))
    await writeFile(policy, JSON.stringify({
      read: ['KB-Readers'], settings: ['KB-Admins'], sync: ['KB-Admins'], models: ['KB-Admins'], policy: ['KB-Admins'],
    }))
    const { service } = await authService({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: mock,
      adGroupPolicyFile: policy,
    })
    return { service, dir }
  }

  it('joins an in-flight domain sign-in and releases the ticket when disposed', async () => {
    const { service } = await adSetup()
    let entered!: () => void, finish!: () => void
    const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { finish = resolve })
    const backend = service.backend!
    vi.spyOn(backend, 'login').mockImplementationOnce(async () => { entered(); await gate; return { principal: 'alice', ticket: 'mock:late' } })
    const retire = vi.spyOn(backend, 'dispose')
    const signIn = service.login('alice', 'fixture')
    const rejected = expect(signIn).rejects.toMatchObject({ code: 'auth_unavailable' })
    await started
    let closed = false
    const close = service.dispose().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    finish(); await rejected; await close
    expect(retire).toHaveBeenCalledWith('mock:late')
    expect(service.activeUser('alice')).toBeUndefined()
    await expect(service.login('alice', 'fixture')).rejects.toMatchObject({ code: 'auth_unavailable' })
  })

  it('bounds concurrent domain helpers and throttles username rotation by peer', async () => {
    const { service } = await adSetup()
    const backend = service as unknown as { ad: MockAdBackend }
    const login = vi.spyOn(backend.ad, 'login').mockRejectedValue(new Error('denied'))
    const burst = await Promise.allSettled(Array.from({ length: 32 }, (_, i) => service.login('u' + i, 'pw', 'peer')))
    expect(login).toHaveBeenCalledTimes(10)
    expect(burst.filter(r => r.status === 'rejected' && r.reason.status === 429)).toHaveLength(22)
    for (let i = 0; i < 20; i++) await expect(service.login('new' + i, 'pw', 'peer')).rejects.toMatchObject({ status: 401 })
    await expect(service.login('new-name', 'pw', 'peer')).rejects.toMatchObject({ status: 429 })
    await expect(service.login('new-name', 'pw', 'other')).rejects.toMatchObject({ status: 401 })
  })

  it('maps nested group membership to permissions and rejects outsiders', async () => {
    const { service } = await adSetup()
    const alice = await service.login('alice@KB.EXAMPLE', 'alice-pw')
    expect(alice.user).toMatchObject({ kind: 'ad', id: 'alice', groups: ['KB-Readers'], permissions: ['read'] })
    expect(alice.user.ticket).toBe('mock:alice')
    const bob = await service.login('bob', 'bob-pw')
    expect(bob.user.permissions).toEqual(['read', 'settings', 'sync', 'models', 'policy'])
    await expect(service.login('carol', 'carol-pw')).rejects.toMatchObject({ code: 'no_permissions', status: 403 })
    await expect(service.login('alice', 'wrong')).rejects.toMatchObject({ code: 'invalid_credentials', status: 401 })
  })

  it('releases expired and evicted tickets through every removal path', async () => {
    const { service } = await adSetup()
    const { user } = await service.login('alice', 'alice-pw')
    const remove = vi.fn()
    const registry = new SessionRegistry(remove)
    const expired = registry.create(user, 1000, 1)
    expect(registry.get(expired.token, 1001)).toBeUndefined()
    registry.create(user, 1000, 1001)
    registry.sweep(2001)
    const oldest = registry.create(user, 1000, 2002)
    for (let i = 0; i < 2048; i++) registry.create(user, 1000, 2002)
    expect(registry.size).toBe(2048)
    expect(registry.get(oldest.token, 2002)).toBeUndefined()
    expect(remove).toHaveBeenCalledTimes(3)
    registry.clear()
    expect(remove).toHaveBeenCalledTimes(2051)
    const dispose = vi.spyOn(service.backend!, 'dispose')
    const short = service.createSession(user, 1)
    const time = vi.spyOn(Date, 'now').mockReturnValue(short.expiresAt)
    try { expect(service.userForToken(short.token)).toBeUndefined() } finally { time.mockRestore() }
    expect(dispose).toHaveBeenCalledWith(user.ticket)
  })

  it('keys real accounts by verified SID across aliases and reassigned principal names', async () => {
    const { service } = await adSetup()
    const backend = service.backend!
    let userSid = 'S-1-5-21-1-2-3-101'
    backend.identity = async () => ({ groups: ['KB-Readers'], userSid, groupSids: [] })
    const alice = await service.login('alice', 'alice-pw')
    const alias = await service.login('bob', 'bob-pw')
    expect(alias.user.id).toBe(alice.user.id)
    expect(alice.user.id).toMatch(/^ad-[a-f0-9]{64}$/)
    userSid = 'S-1-5-21-1-2-3-102'
    expect((await service.login('alice', 'alice-pw')).user.id).not.toBe(alice.user.id)
  })

  it('keeps sessions process-local (a restart clears every AD session)', async () => {
    const { service } = await adSetup()
    const result = await service.login('alice', 'alice-pw')
    expect(service.userForToken(result.token)).toBeDefined()
    // A fresh process has an empty registry and a fresh session authority.
    const { service: restarted } = await adSetup()
    expect(restarted.userForToken(result.token)).toBeUndefined()
    expect(restarted.authStatus({ headers: { cookie: `dsh_kb_session=${result.token}` } }).signedIn).toBe(false)
  })

  it('fails AD sign-in closed when the backend cannot be configured', async () => {
    const { service } = await authService({ authMode: 'ad', adBackend: 'mock', adMockFile: '/nonexistent/users.json' })
    expect(service.unavailableReason).toMatch(/mock AD file|ENOENT|no such file|cannot find/i)
    await expect(service.login('alice', 'alice-pw')).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' })
  })

  it.each(['missing', 'malformed'])('leaves mock AD unavailable with a %s policy file', async state => {
    const dir = await tempDir()
    const mock = join(dir, 'users.json')
    const policy = join(dir, 'policy.json')
    await writeFile(mock, JSON.stringify({ users: { alice: { password: 'alice-pw', groups: ['KB-Readers'], paths: [] } } }))
    if (state === 'malformed') await writeFile(policy, '{')
    const { service } = await authService({
      authMode: 'ad', adBackend: 'mock', adMockFile: mock, adGroupPolicyFile: policy,
    })
    expect(service.unavailableReason).toBeTruthy()
    expect(service.backend).toBeUndefined()
    await expect(service.login('alice', 'alice-pw')).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' })
  })

  it('reports AuthError for a missing session', async () => {
    const { service } = await adSetup()
    expect(() => service.requirePermission({ headers: {} }, 'read')).toThrow(AuthError)
    expect(() => service.requirePermission({ headers: {} }, 'read')).toThrow(/Sign in/)
  })
})

it('selects the newest still-active session on an account sign-in', () => {
  const sessions = new SessionRegistry()
  const reader = { id: 'operator', name: 'Operator', kind: 'ad' as const, groups: [], permissions: ['read' as const] }
  const operator = { ...reader, permissions: ['read', 'sync'] as Array<'read' | 'sync'> }
  const first = sessions.create(reader, 10_000)
  const latest = sessions.create(operator, 10_000)
  try {
    expect(sessions.currentUser(reader.id)).toBe(operator)
    sessions.delete(latest.token)
    expect(sessions.currentUser(reader.id)).toBe(reader)
  } finally { sessions.delete(first.token); sessions.delete(latest.token) }
})
