/**
 * Per-user ACL tests with the mock AD backend: SMB path mapping, fast open
 * file checks, digest requirements, shared-base bypass, caching and fail-closed
 * behaviour.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccessController, probeForDocument } from '../src/knowledge/acl.js'
import { MockAdBackend, type AdBackend, type Probe } from '../src/knowledge/auth/ad.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import type { Store } from '../src/knowledge/store.js'
import type { KnowledgeBase, KnowledgeDocument } from '../src/knowledge/types.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const alice: SessionUser = {
  id: 'alice', name: 'alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'], ticket: 'mock:alice',
}

function doc(id: string, baseId: string, patch: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id, baseId, title: id, sourceType: 'file', charCount: 10, chunkCount: 1, createdAt: 1,
    ...patch,
  }
}

function base(id: string, config?: KnowledgeBase['config']): KnowledgeBase {
  return { id, name: id, description: '', createdAt: 1, updatedAt: 1, ...(config !== undefined ? { config } : {}) }
}

function fakeStore(bases: KnowledgeBase[], documents: KnowledgeDocument[]): Store {
  const baseMap = new Map(bases.map(entry => [entry.id, entry]))
  const docMap = new Map(documents.map(entry => [entry.id, entry]))
  return {
    getBase: (id: string) => baseMap.get(id),
    getDocument: (id: string) => docMap.get(id),
    listDocuments: () => [...docMap.values()],
  } as unknown as Store
}

async function mockBackend(users: Record<string, { password: string; groups: string[]; paths: string[] }>): Promise<MockAdBackend> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-acl-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'users.json')
  await writeFile(file, JSON.stringify({ users }))
  return MockAdBackend.load(file)
}

const SMB = { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: true as const }

describe('probeForDocument', () => {
  const store = fakeStore([], [])

  it('probes the containing folder by default (no file digest)', () => {
    const probe = probeForDocument(store, base('b', { smb: { server: 'dc1.kb.example', share: 'Data', localRoot: '/srv/kb' } }), doc('d', 'b', {
      sourceType: 'file', sourcePath: '/srv/kb/note.md', sourceHash: 'a'.repeat(64),
    }))
    expect(probe).toEqual({ server: 'dc1.kb.example', share: 'Data', parts: [], directory: true })
  })

  it('supports fast file-handle open mode without hashing entire files over SMB', () => {
    const probe = probeForDocument(
      store,
      base('b', { smb: { server: 'dc1.kb.example', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } }),
      doc('d', 'b', { sourcePath: '/srv/kb/team/large-50mb.pdf' }),
    )
    expect(probe).toEqual({
      server: 'dc1.kb.example',
      share: 'Data',
      parts: ['Engineering', 'team', 'large-50mb.pdf'],
      directory: false,
    })
    expect((probe as Probe).digest).toBeUndefined()
  })

  it('maps a file under localRoot to prefix-relative SMB parts in digest mode', () => {
    for (const mode of [true, 'digest'] as const) {
      const probe = probeForDocument(store, base('b', { smb: { ...SMB, verifyFiles: mode } }), doc('d', 'b', {
        sourcePath: '/srv/kb/team/report.pdf', sourceHash: 'a'.repeat(64),
      }))
      expect(probe).toEqual({
        server: 'dc1.kb.example', share: 'Data', parts: ['Engineering', 'team', 'report.pdf'],
        directory: false, digest: 'a'.repeat(64),
      })
    }
  })

  it('derives the local root from the top directory container', () => {
    const documents = [
      doc('root', 'b', { sourceType: 'directory', sourcePath: '/srv/kb' }),
      doc('sub', 'b', { sourceType: 'directory', sourcePath: '/srv/kb/team', parentDirectoryId: 'root' }),
      doc('file', 'b', { sourcePath: '/srv/kb/team/a.md', sourceHash: 'b'.repeat(64), parentDirectoryId: 'sub' }),
    ]
    const localStore = fakeStore([], documents)
    const derived = base('b', { smb: { server: 'dc1', share: 'Data', prefix: 'Engineering' } })
    expect(probeForDocument(localStore, derived, documents[2]!)).toMatchObject({
      parts: ['Engineering', 'team'], directory: true,
    })
    expect(probeForDocument(localStore, derived, documents[1]!)).toMatchObject({
      parts: ['Engineering', 'team'], directory: true,
    })
  })

  it('fails closed for missing digests, traversal and internal documents', () => {
    const b = base('b', { smb: SMB })
    expect(probeForDocument(store, b, doc('d', 'b', { sourcePath: '/srv/kb/a.md' }))).toBe('deny')
    expect(probeForDocument(store, b, doc('d', 'b', { sourcePath: '/etc/passwd', sourceHash: 'a'.repeat(64) }))).toBe('deny')
    expect(probeForDocument(store, b, doc('d', 'b', { sourcePath: '/srv/kb/a.md', sourceHash: 'NOT-A-DIGEST' }))).toBe('deny')
    expect(probeForDocument(store, b, doc('t', 'b', { sourceType: 'text' }))).toBeUndefined()
    expect(probeForDocument(store, b, doc('u', 'b', { sourceType: 'url' }))).toBeUndefined()
    expect(probeForDocument(store, base('plain'), doc('d', 'plain', { sourcePath: '/x' }))).toBeUndefined()
  })
})

describe('AccessController', () => {
  const bases = [
    base('eng', { smb: SMB }),
    base('hr', { smb: { ...SMB, prefix: 'HR' } }),
    base('shared', { smb: { ...SMB, prefix: 'Public' }, shared: true }),
    base('internal'),
  ]
  const documents = [
    doc('pub', 'eng', { sourcePath: '/srv/kb/pub.md', sourceHash: 'a'.repeat(64) }),
    doc('secret', 'eng', { sourcePath: '/srv/kb/secret.md', sourceHash: 'b'.repeat(64) }),
    doc('no-digest', 'eng', { sourcePath: '/srv/kb/legacy.md' }),
    doc('note', 'eng', { sourceType: 'text' }),
    doc('hr-doc', 'hr', { sourcePath: '/srv/hr/salaries.md', sourceHash: 'c'.repeat(64) }),
    doc('shared-doc', 'shared', { sourcePath: '/srv/kb/public.md', sourceHash: 'd'.repeat(64) }),
    doc('internal-doc', 'internal', { sourcePath: '/anywhere.md', sourceHash: 'e'.repeat(64) }),
  ]

  async function controller(overrides: Partial<ConstructorParameters<typeof AccessController>[0]> = {}) {
    const ad = await mockBackend({
      alice: { password: 'pw', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/pub.md'] },
    })
    const store = fakeStore(bases, documents)
    return new AccessController({
      store: () => store,
      authMode: () => 'ad',
      ad: () => ad,
      ...overrides,
    })
  }

  it('allows granted files/internal documents and hides denied files', async () => {
    const acl = await controller()
    const allowed = await acl.allowed(alice, ['pub', 'secret', 'no-digest', 'note', 'internal-doc'])
    expect([...allowed].sort()).toEqual(['internal-doc', 'note', 'pub'])
  })

  it('bypasses the SMB check for a shared base', async () => {
    const acl = await controller()
    const allowed = await acl.allowed(alice, ['shared-doc', 'hr-doc'])
    expect([...allowed]).toEqual(['shared-doc'])
  })

  it('lets a shared base in for the ticketless service principal', async () => {
    const acl = await controller()
    expect([...(await acl.allowed(undefined, ['shared-doc']))]).toEqual(['shared-doc'])
    expect((await acl.allowed(undefined, ['pub'])).size).toBe(0)
  })

  it('fails closed when there is no ticket or the backend throws', async () => {
    const acl = await controller()
    const noTicket: SessionUser = { ...alice, ticket: undefined }
    expect((await acl.allowed(noTicket, ['pub'])).size).toBe(0)

    const failing = await controller({
      ad: () => ({
        login: async () => { throw new Error('no') },
        groups: async () => [],
        checkAccess: async () => { throw new Error('SMB down') },
        dispose: async () => undefined,
      }) as AdBackend,
    })
    expect((await failing.allowed(alice, ['pub'])).size).toBe(0)
  })

  it('retains verified batches but retries an SMB outage without caching it as denial', async () => {
    const sizes: number[] = []
    const acl = await controller({ ad: () => ({
      checkAccess: async (_ticket: string, probes: readonly Probe[]) => {
        sizes.push(probes.length)
        if (sizes.length === 2) throw new Error('unreachable')
        return probes.map(() => true)
      },
    }) as AdBackend })
    const entries = Array.from({ length: 66 }, (_, i) => ({ relativePath: i + '.md', directory: false }))
    await expect(acl.canImportPaths(alice, base('b', { smb: SMB }), entries)).rejects.toMatchObject({ status: 503 })
    expect((await acl.canImportPaths(alice, base('b', { smb: SMB }), entries)).every(Boolean)).toBe(true)
    expect(sizes).toEqual([64, 2, 2])
  })

  it('caches decisions for about a minute', async () => {
    let now = 1_000
    let calls = 0
    let grant = true
    const backend: AdBackend = {
      login: async () => ({ principal: 'alice', ticket: 'mock:alice' }),
      groups: async () => ['KB-Readers'],
      checkAccess: async (_ticket, probes: readonly Probe[]) => {
        calls++
        return probes.map(() => grant)
      },
      dispose: async () => undefined,
    }
    const acl = await controller({ ad: () => backend, now: () => now, cacheMs: 60_000 })
    expect(await acl.allowed(alice, ['pub'])).toEqual(new Set(['pub']))
    grant = false
    expect(await acl.allowed(alice, ['pub'])).toEqual(new Set(['pub']))
    expect(calls).toBe(1)
    now += 60_001
    expect((await acl.allowed(alice, ['pub'])).size).toBe(0)
    expect(calls).toBe(2)
  })

  it('does not carry cached grants across tickets or into ticketless requests', async () => {
    const acl = await controller()
    expect(await acl.allowed(alice, ['pub'])).toEqual(new Set(['pub']))
    expect(await acl.baseVisible(alice, bases[0]!)).toBe(true)
    for (const ticket of [undefined, '', 'mock:other']) {
      expect((await acl.allowed({ ...alice, ticket }, ['pub'])).size).toBe(0)
      expect(await acl.baseVisible({ ...alice, ticket }, bases[0]!)).toBe(false)
    }
  })

  it('probes each containing folder once, without crossing file or share boundaries', async () => {
    const probes: Probe[] = []
    const backend: AdBackend = {
      login: async () => { throw new Error('not called') }, groups: async () => [],
      checkAccess: async (_ticket, batch) => {
        probes.push(...batch)
        return batch.map(probe => probe.parts.join('/') === 'Engineering')
      },
      dispose: async () => undefined,
    }
    const store = fakeStore([base('eng', { smb: { ...SMB, verifyFiles: false } })], [
      ...documents, doc('other', 'eng', { sourcePath: '/srv/kb/Finance/report.md' }),
    ])
    const acl = await controller({ store: () => store, ad: () => backend })
    expect(await acl.allowed(alice, ['pub', 'secret', 'other'])).toEqual(new Set(['pub', 'secret']))
    expect(probes.map(probe => probe.parts)).toEqual([['Engineering'], ['Engineering', 'Finance']])
    expect(await acl.baseVisible(alice, bases[0]!)).toBe(true)
    expect(probes).toHaveLength(2)
  })

  it('rechecks an inherited mount during and after admission', async () => {
    const root = doc('root', 'mapped', { sourceType: 'directory', sourcePath: '/srv/team' })
    const file = doc('file', 'mapped', { sourcePath: '/srv/team/report.md', parentDirectoryId: root.id })
    const store = fakeStore([base('mapped', { smb: { server: 'dc', share: 'team' } })], [root, file])
    let moving = false
    const acl = await controller({ store: () => store, ad: () => ({
      checkAccess: async () => { if (moving) Object.assign(root, { relocatingSource: true }); return [true] },
    }) as unknown as AdBackend })
    const first = await acl.allowed(alice, [file.id])
    expect(first.has(file.id)).toBe(true)
    moving = true
    acl.clear()
    expect([...(await acl.allowed(alice, [file.id]))]).toEqual([])
    expect(first.has(file.id)).toBe(false)
  })

  it('decides base visibility from the share root', async () => {
    const acl = await controller()
    expect(await acl.baseVisible(alice, bases[0]!)).toBe(true)
    expect(await acl.baseVisible(alice, bases[1]!)).toBe(false)
    expect(await acl.baseVisible(alice, bases[2]!)).toBe(true)
    expect(await acl.baseVisible(alice, bases[3]!)).toBe(true)
    expect(await acl.baseVisible(undefined, bases[0]!)).toBe(false)
    expect(await acl.baseVisible(undefined, bases[2]!)).toBe(true)
    expect(await acl.baseVisible(undefined, bases[3]!)).toBe(true)
  })
})
