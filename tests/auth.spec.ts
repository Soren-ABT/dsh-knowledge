/**
 * Authentication unit tests: async scrypt local admin, group policy, the mock AD
 * backend, orphaned Kerberos ticket cleanup, Windows Server AD DS & Samba 4
 * Python worker compatibility, and the AuthService session lifecycle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthError, AuthService } from '../src/knowledge/auth/service.js'
import { cleanupOrphanedAdTickets, defaultAdWorkerPath, MockAdBackend, globMatch } from '../src/knowledge/auth/ad.js'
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
  return { ...patch } as unknown as Config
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

describe('local admin password (async scrypt)', () => {
  it('hashes with async scrypt and verifies in constant time without blocking timers', async () => {
    let timerFired = false
    const timer = setTimeout(() => { timerFired = true }, 1)
    const hashPromise = hashPassword('correct horse battery staple')
    expect(hashPromise).toBeInstanceOf(Promise)
    const hash = await hashPromise
    clearTimeout(timer)
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/)
    expect(hash).not.toContain('correct horse')
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true)
    expect(await verifyPassword('wrong password', hash)).toBe(false)
    const fields = hash.split('$')
    const short = Buffer.from(fields[5]!, 'base64url').subarray(0, 1).toString('base64url')
    for (const bad of [hash + '$', hash + '=', hash.replace('$16384$', '$016384$'), [...fields.slice(0, 5), short].join('$')]) {
      expect(await verifyPassword('correct horse battery staple', bad)).toBe(false)
    }
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false)
    expect(await verifyPassword('x', 'scrypt$bad$0$0$$')).toBe(false)
    // Concurrently verifying multiple hashes keeps the event loop responsive.
    timerFired = false
    const tick = new Promise<void>(resolve => setTimeout(() => { timerFired = true; resolve() }, 1))
    await Promise.all([verifyPassword('correct horse battery staple', hash), tick])
    expect(timerFired).toBe(true)
  })

  it('rejects short passwords and control characters', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/at least 10/)
    await expect(hashPassword('long enough password\n')).rejects.toThrow(/control/)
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

describe('mock AD backend and orphaned ticket cleanup', () => {
  it('matches `**` across separators and `*` within one segment', () => {
    expect(globMatch('**', 'Engineering/team/a.md')).toBe(true)
    expect(globMatch('Engineering/**', 'Engineering/team/a.md')).toBe(true)
    expect(globMatch('Engineering/*.md', 'Engineering/a.md')).toBe(true)
    expect(globMatch('Engineering/*.md', 'Engineering/team/a.md')).toBe(false)
  })

  it('cleans up orphaned kb-ad-* directories owned by current UID while skipping symlinks and unrelated dirs', async () => {
    const base = await tempDir()
    const orphan = join(base, 'kb-ad-stale123')
    const keep = join(base, 'other-dir')
    const target = join(base, 'real-target')
    const link = join(base, 'kb-ad-symlink')
    await mkdir(orphan)
    await writeFile(join(orphan, 'ticket'), 'stale-krb5')
    await mkdir(keep)
    await mkdir(target)
    await symlink(target, link)

    const removed = await cleanupOrphanedAdTickets(base)
    expect(removed).toBe(1)
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(keep)).toBe(true)
    expect(existsSync(target)).toBe(true)
    expect(existsSync(link)).toBe(true)
  })
})

describe('AuthService lifecycle', () => {
  async function adSetup() {
    const dir = await tempDir()
    const mock = join(dir, 'users.json')
    const policy = join(dir, 'policy.json')
    await writeFile(mock, JSON.stringify({
      users: {
        alice: { password: 'alice-pw', groups: ['KB-Readers'], paths: ['Engineering/**'] },
        bob: { password: 'bob-pw', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
        carol: { password: 'carol-pw', groups: ['Other'], paths: [] },
      },
    }))
    await writeFile(policy, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins'],
      sync: ['KB-Admins'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))
    return authService({ authMode: 'ad', adBackend: 'mock', adMockFile: mock, adGroupPolicyFile: policy })
  }

  it('defaults authMode to none for upstream compatibility', async () => {
    const { service } = await authService({})
    expect(service.mode()).toBe('none')
    const status = service.authStatus({ headers: {} })
    expect(status.mode).toBe('none')
    expect(status.signedIn).toBe(true)
    expect(status.canConfigure).toBe(true)
  })

  it('bootstraps local admin password and enforces sessions', async () => {
    const { service, setupToken } = await authService({ authMode: 'local' })
    expect(service.authStatus({ headers: {} }).bootstrap).toBe(true)
    const token = setupToken()
    expect(token.length).toBeGreaterThan(10)
    await expect(service.setAdminPassword('correct horse battery staple', undefined, 'wrong')).rejects.toMatchObject({
      status: 403, code: 'setup_token_required',
    })
    await service.setAdminPassword('correct horse battery staple', undefined, token)
    const login = await service.login('', 'correct horse battery staple', '127.0.0.1')
    expect(login.user.id).toBe('local-admin')
    expect(service.userForToken(login.token)?.id).toBe('local-admin')
    expect(sessionCookie(login.token, login.maxAgeSeconds, { secure: true })).toContain('Secure')
    expect(await service.logout(login.token)).toBe(true)
    expect(service.userForToken(login.token)).toBeUndefined()
  })

  it('signs in AD users, resolves group policy, and rejects unauthorized accounts', async () => {
    const { service } = await adSetup()
    const alice = await service.login('alice', 'alice-pw')
    expect(alice.user.permissions).toEqual(['read'])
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

  it('fails AD sign-in closed when the backend or policy cannot be loaded', async () => {
    const { service } = await authService({ authMode: 'ad', adBackend: 'mock', adMockFile: '/nonexistent/users.json' })
    expect(service.unavailableReason).toMatch(/mock AD file|ENOENT|no such file|cannot find/i)
    await expect(service.login('alice', 'alice-pw')).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' })
    expect(() => service.requirePermission({ headers: {} }, 'read')).toThrow(AuthError)
  })
})

describe('check_access.py Samba 4 and Windows Server AD DS compatibility', () => {
  it('resolves tokenGroups on both Samba 4 (RootDSE) and Windows Server AD DS (user DN fallback)', async () => {
    const stubDir = await tempDir()
    const sambaPkg = join(stubDir, 'samba')
    await mkdir(join(sambaPkg, 'dcerpc'), { recursive: true })
    await writeFile(join(stubDir, 'ldb.py'), `
SCOPE_BASE = 0
SCOPE_SUBTREE = 2
def binary_encode(value):
    return str(value)
`)
    await writeFile(join(sambaPkg, '__init__.py'), '')
    await writeFile(join(sambaPkg, 'gensec.py'), 'FEATURE_SEAL = 1\n')
    await writeFile(join(sambaPkg, 'dcerpc', '__init__.py'), '')
    await writeFile(join(sambaPkg, 'dcerpc', 'security.py'), 'dom_sid = object()\n')
    await writeFile(join(sambaPkg, 'ndr.py'), `
def ndr_unpack(_cls, value):
    return value.decode('utf-8') if isinstance(value, (bytes, bytearray)) else str(value)
`)
    await writeFile(join(sambaPkg, 'param.py'), `
class LoadParm:
    def set(self, k, v): pass
`)
    await writeFile(join(sambaPkg, 'credentials.py'), `
MUST_USE_KERBEROS = 1
SMB_SIGNING_REQUIRED = 2
SMB_ENCRYPTION_REQUIRED = 3
class Credentials:
    def set_named_ccache(self, p): self.ccache = p
    def set_kerberos_state(self, s): pass
    def set_smb_signing(self, s): pass
    def set_smb_encryption(self, s): pass
    def get_gensec_features(self): return 0
    def set_gensec_features(self, f): pass
    def get_principal(self): return 'alice@CORP.EXAMPLE'
`)
    await writeFile(join(sambaPkg, 'samdb.py'), `
import os

class _Entry(dict):
    def __init__(self, dn, data):
        super().__init__(data)
        self.dn = dn

class SamDB:
    def __init__(self, url, credentials, lp):
        self.mode = os.environ.get('TEST_AD_MODE', 'samba4')

    def domain_dn(self):
        return 'DC=corp,DC=example'

    def search(self, base='', scope=0, expression=None, attrs=None):
        user_sid = b'S-1-5-21-100-200-300-1001'
        group_sid = b'S-1-5-21-100-200-300-2001'
        if base == '' and scope == 0:
            if self.mode in ('windows', 'windows_multi_bytes'):
                # Windows Server AD DS RootDSE does NOT return tokenGroups.
                return [_Entry('', {})]
            return [_Entry('', {'tokenGroups': [user_sid, group_sid]})]
        if base == '<SID=S-1-5-21-100-200-300-1001>' and scope == 0:
            return [_Entry('CN=Alice,CN=Users,DC=corp,DC=example', {
                'objectSid': [user_sid],
                'objectClass': [b'top', b'person', b'user'],
                'tokenGroups': [user_sid, group_sid],
            })]
        if base == 'DC=corp,DC=example' and expression and 'objectClass=user' in expression:
            if self.mode == 'windows_multi_bytes':
                return [
                    _Entry('CN=AliceOther,CN=Users,DC=corp,DC=example', {
                        'objectSid': [b'S-1-5-21-100-200-300-9999'],
                        'userPrincipalName': [b'alice@other.example'],
                        'sAMAccountName': [b'alice'],
                    }),
                    _Entry('CN=Alice,CN=Users,DC=corp,DC=example', {
                        'objectSid': [user_sid],
                        'userPrincipalName': [b'alice@corp.example'],
                        'sAMAccountName': [b'alice'],
                    }),
                ]
            return [_Entry('CN=Alice,CN=Users,DC=corp,DC=example', {
                'objectSid': [user_sid],
                'userPrincipalName': ['alice@corp.example'],
                'sAMAccountName': ['alice'],
            })]
        if base == 'CN=Alice,CN=Users,DC=corp,DC=example' and scope == 0:
            return [_Entry(base, {
                'objectSid': [user_sid],
                'objectClass': [b'top', b'person', b'user'],
                'tokenGroups': [group_sid],
            })]
        if base == 'DC=corp,DC=example' and expression and 'objectClass=group' in expression:
            if self.mode == 'windows_multi_bytes':
                return [
                    _Entry('CN=KB-Readers,CN=Users,DC=corp,DC=example', {
                        'objectSid': [group_sid],
                        'sAMAccountName': [b'KB-Readers'],
                    }),
                    _Entry('CN=SID-Only,CN=Users,DC=corp,DC=example', {
                        'objectSid': [group_sid],
                    }),
                ]
            return [_Entry('CN=KB-Readers,CN=Users,DC=corp,DC=example', {
                'objectSid': [group_sid],
                'sAMAccountName': 'KB-Readers',
            })]
        return []
`)

    const workerPath = defaultAdWorkerPath()
    const payload = JSON.stringify({
      action: 'groups',
      dc: 'dc01.corp.example',
      groups: ['KB-Readers', 'KB-Admins', 'S-1-5-21-100-200-300-2001'],
      principal: 'alice@CORP.EXAMPLE',
    })

    for (const mode of ['samba4', 'windows', 'windows_multi_bytes'] as const) {
      const stdout = execFileSync('python3', [workerPath], {
        env: { ...process.env, PYTHONPATH: stubDir, KRB5CCNAME: 'FILE:/tmp/fake', TEST_AD_MODE: mode },
        input: payload,
        encoding: 'utf8',
      })
      const parsed = JSON.parse(stdout) as { userSid: string; groupSids: string[]; groups: string[] }
      expect(parsed).toEqual({
        userSid: 'S-1-5-21-100-200-300-1001',
        groupSids: ['S-1-5-21-100-200-300-2001'],
        groups: ['KB-Readers', 'S-1-5-21-100-200-300-2001'],
      })
    }
  })
})
