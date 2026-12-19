import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

const EMBEDDING = { embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'old-model' } as const

async function mount() {
  const dir = await mkdtemp(join(tmpdir(), 'kb-global-config-'))
  vi.stubEnv('DSH_HOME', dir)
  const fetchMock = vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] }
    return new Response(JSON.stringify({ data: body.input.map(text => ({ embedding: text.includes('alpha') ? [1, 0] : [0, 1] })) }))
  })
  vi.stubGlobal('fetch', fetchMock)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  // Lexical baseline: 0.8 defaults to a local embedding model, which would
  // auto-provision/download in the background and make these config tests
  // depend on the network and a large cache.
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config), embeddingProvider: 'none', embeddingModel: '', chunkStorePath: join(dir, 'chunks.sqlite'),
  })
  onTestFinished(async () => { await fiber.dispose(); await rm(dir, { recursive: true, force: true }) })
  const service = ctx.get('knowledge') as KnowledgeService
  const store = (service as unknown as { store: Store }).store
  return { service, store, fetchMock }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('global embedding configuration', () => {
  it.each([{ embeddingModel: 'new-model' }, { embeddingProvider: 'ollama' as const }, { embeddingBaseUrl: 'https://replacement.invalid' }])(
    'rejects $embeddingModel$embeddingProvider$embeddingBaseUrl on populated inheriting bases before saving any fields', async patch => {
      const { service, store, fetchMock } = await mount()
      await service.setConfig(EMBEDDING)
      const base = await service.createBase({ name: 'inherited' })
      const doc = await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' })
      const before = service.getConfig()
      const chunks = store.listChunks(base.id)
      fetchMock.mockClear()
      await expect(service.setConfig({ ...patch, topK: 13 })).rejects.toMatchObject({ code: 'embedding_rebuild', message: expect.stringContaining('inherited') })
      expect(service.getConfig()).toEqual(before)
      expect(store.listChunks(base.id)).toEqual(chunks)
      expect(fetchMock).not.toHaveBeenCalled()
      expect((await service.search({ query: 'alpha', baseId: base.id, mode: 'vector' })).hits[0]?.docId).toBe(doc.id)
    },
  )

  it('can retain the original library with explicit settings when changing global defaults', async () => {
    const { service } = await mount()
    await service.setConfig(EMBEDDING)
    const base = await service.createBase({ name: 'Archive' })
    await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' })
    await expect(service.setConfig({ embeddingModel: 'replacement' })).rejects.toThrow(/Archive/)
    await service.renameBase(base.id, { config: EMBEDDING })
    await service.setConfig({ embeddingModel: 'replacement' })
    expect(service.getConfigFor(base.id)).toMatchObject(EMBEDDING)
    expect(service.getConfig().embeddingModel).toBe('replacement')
  })

  it('uses the same trimmed model for settings, stored vectors and requests', async () => {
    const { service, store, fetchMock } = await mount()
    await service.setConfig(EMBEDDING)
    const base = await service.createBase({ name: 'same model' })
    await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' })
    const chunks = store.listChunks(base.id)
    fetchMock.mockClear()
    await service.setConfig({ embeddingModel: ' old-model ' })
    expect(store.listChunks(base.id)).toEqual(chunks)
    expect(fetchMock).not.toHaveBeenCalled()
    await service.addTextDocument({ baseId: base.id, title: 'beta', content: 'beta evidence' })
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).model).toBe('old-model')
  })

  it('keeps whitespace delimiters through persistence and rejects incomplete remote connections', async () => {
    const { service } = await mount()
    const config = { embeddingProvider: 'openai' as const, embeddingModel: 'new' }
    await expect(service.createBase({ name: 'bad', config })).rejects.toThrow(/base URL/)
    const base = await service.createBase({ name: 'columns', config: { smartChunk: false, chunkSeparator: '\n' } })
    expect(service.getConfigFor(base.id).chunkSeparator).toBe('\n')
    await expect(service.renameBase(base.id, { config })).rejects.toThrow(/base URL/)
    await service.renameBase(base.id, { config: { chunkSeparator: '\t' } })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'cells', content: 'Alpha\tBeta' })
    expect(service.listChunks(doc.id).map(chunk => chunk.text)).toEqual(['Alpha', 'Beta'])
    await service.renameBase(base.id, { config: { chunkSeparator: '' } })
    expect(service.getConfigFor(base.id).chunkSeparator).toEqual(service.getConfig().chunkSeparator)
  })

  it('detects model changes when only the provider is overridden per base', async () => {
    const { service } = await mount()
    await service.setConfig(EMBEDDING)
    const base = await service.createBase({ name: 'partial override', config: { embeddingProvider: 'openai' } })
    await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' })
    await expect(service.setConfig({ embeddingModel: 'new-model' })).rejects.toMatchObject({ code: 'embedding_rebuild' })
    expect(service.getConfigFor(base.id).embeddingModel).toBe('old-model')
  })

  it('allows a global model change for empty bases and preserves fully overridden populated bases', async () => {
    const { service, fetchMock } = await mount()
    const empty = await service.createBase({ name: 'empty inherited' })
    const fixed = await service.createBase({ name: 'fixed', config: EMBEDDING })
    await service.addTextDocument({ baseId: fixed.id, title: 'alpha', content: 'alpha evidence' })
    const reindex = vi.spyOn(service, 'reindexDocument')
    fetchMock.mockClear()
    await service.setConfig({ ...EMBEDDING, embeddingModel: 'new-model' })
    expect(service.getConfigFor(empty.id).embeddingModel).toBe('new-model')
    expect(service.getConfigFor(fixed.id).embeddingModel).toBe('old-model')
    expect(reindex).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('backfills all inheriting lexical bases while preserving disabled embeddings and other settings', async () => {
    const { service, store } = await mount()
    await service.setConfig({ topK: 9 })
    const bases = await Promise.all(['first', 'second'].map(name => service.createBase({ name })))
    const disabled = await service.createBase({ name: 'disabled', config: { embeddingProvider: 'none' } })
    const documents = []
    for (const base of [...bases, disabled]) {
      documents.push(await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' }))
    }
    await service.waitForIdle()
    await service.setEnabled(false)
    await service.setEnabledBaseIds([bases[0]!.id])
    const reindex = vi.spyOn(service, 'reindexDocument')
    await service.setConfig(EMBEDDING)
    await service.waitForIdle()
    expect(reindex.mock.calls.map(([id]) => id).sort()).toEqual(documents.slice(0, 2).map(doc => doc.id).sort())
    expect(reindex.mock.calls.every(([, options]) => options?.mode === 'rechunk')).toBe(true)
    for (const base of bases) {
      expect(store.listChunks(base.id).every(chunk => chunk.embedding?.length === 2)).toBe(true)
      const result = await service.search({ query: 'alpha', baseId: base.id, mode: 'vector' })
      expect(result.mode).toBe('vector')
      expect(result.hits).toHaveLength(1)
    }
    expect(store.listChunks(disabled.id).every(chunk => chunk.embedding === undefined)).toBe(true)
    expect(service.getConfig().topK).toBe(9)
    expect(service.isEnabled()).toBe(false)
    expect(service.getEnabledBaseIds()).toEqual([bases[0]!.id])
    expect(service.listDocuments(disabled.id)[0]?.id).toBe(documents[2]!.id)
  })

  it('finishes the saved embedding job if clearing a newly private upload default fails', async () => {
    const { service, store } = await mount()
    const base = await service.createBase({ name: 'owner', config: { ownerId: 'alice', shared: true } })
    await service.addTextDocument({ baseId: base.id, title: 'policy', content: 'policy evidence' })
    expect(service.getDefaultBaseId()).toBe(base.id)
    vi.spyOn(store, 'setDefaultBaseId').mockRejectedValueOnce(new Error('default write failed'))
    await expect(service.renameBase(base.id, { config: { ...EMBEDDING, shared: false } })).rejects.toThrow('default write failed')
    expect(service.getDefaultBaseId()).toBeUndefined()
    expect(service.getConfigFor(base.id).embeddingProvider).toBe(EMBEDDING.embeddingProvider)
    await service.waitForIdle()
    expect(store.listChunks(base.id)[0]?.embedding).toEqual([0, 1])
  })

  it.each(['global', 'base'])('keeps %s settings retryable if a backfill record cannot be saved', async scope => {
    const { service, store } = await mount()
    const bases = await Promise.all(['first', 'second'].map(name => service.createBase({ name })))
    for (const base of bases) await service.addTextDocument({ baseId: base.id, title: 'alpha', content: 'alpha evidence' })
    await service.waitForIdle()
    const { resumeStore } = service as unknown as { resumeStore: import('../src/knowledge/import-resume.js').DirectoryImportResumeStore }
    const remember = resumeStore.remember.bind(resumeStore)
    const spy = vi.spyOn(resumeStore, 'remember')
    if (scope === 'global') spy.mockImplementationOnce(remember)
    spy.mockRejectedValueOnce(new Error('disk full'))
    const apply = () => scope === 'global' ? service.setConfig(EMBEDDING) : service.renameBase(bases[0]!.id, { config: EMBEDDING })
    await expect(apply()).rejects.toThrow('Could not save')
    expect(await resumeStore.list()).toEqual([])
    for (const base of bases) expect(service.getConfigFor(base.id).embeddingProvider).toBe('none')
    await apply()
    await service.waitForIdle()
    for (const base of bases.slice(0, scope === 'global' ? 2 : 1)) {
      expect(store.listChunks(base.id)[0]?.embedding).toEqual([1, 0])
    }
  })

  it('validates every affected base before saving or starting any backfill', async () => {
    const { service, store } = await mount()
    const ready = await service.createBase({ name: 'backfillable' })
    const missing = await service.createBase({ name: 'missing source' })
    await service.addTextDocument({ baseId: ready.id, title: 'alpha', content: 'alpha evidence' })
    const doc = await service.addTextDocument({ baseId: missing.id, title: 'beta', content: 'beta evidence' })
    await service.waitForIdle()
    await store.putDocument({ ...store.getDocument(doc.id)!, rawText: undefined, rawFilePath: undefined })
    const reindex = vi.spyOn(service, 'reindexDocument')
    await expect(service.setConfig(EMBEDDING)).rejects.toMatchObject({ code: 'embedding_source_missing', message: expect.stringContaining('missing source') })
    expect(service.getConfig().embeddingProvider).toBe('none')
    expect(reindex).not.toHaveBeenCalled()
    expect(store.listChunks(ready.id).every(chunk => chunk.embedding === undefined)).toBe(true)
  })

  it('rejects enabling embeddings during an active import without changing the global defaults', async () => {
    const { service, fetchMock } = await mount()
    const lexical = await service.createBase({ name: 'lexical' })
    await service.addTextDocument({ baseId: lexical.id, title: 'alpha', content: 'alpha evidence' })
    const busy = await service.createBase({ name: 'busy', config: EMBEDDING })
    let release!: (response: Response) => void
    const response = new Promise<Response>(resolve => { release = resolve })
    fetchMock.mockReturnValueOnce(response)
    const pending = service.addTextDocument({ baseId: busy.id, title: 'beta', content: 'beta evidence' })
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      await expect(service.setConfig(EMBEDDING)).rejects.toMatchObject({ code: 'embedding_busy' })
      expect(service.getConfig().embeddingProvider).toBe('none')
    } finally {
      release(new Response(JSON.stringify({ data: [{ embedding: [0, 1] }] })))
      await pending
    }
  })
})
