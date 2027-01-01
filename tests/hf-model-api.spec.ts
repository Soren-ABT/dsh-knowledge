import { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as embedding from '../src/knowledge/embed.js'
import * as reranking from '../src/knowledge/local-rerank.js'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import { KnowledgeApi } from '../src/ui/client/api.js'

const id = 'examples/encoder'
const hub = 'https://models.example.org/hub'
const registry = '.dsh-rerank-models.json'
const definition = {
  version: '1.0', added_tokens: [], decoder: null, normalizer: null, post_processor: null,
  pre_tokenizer: { type: 'WhitespaceSplit' },
  model: { type: 'WordLevel', unk_token: '[UNK]', vocab: { '[UNK]': 0, A: 1, 知识: 2 } },
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  embedding.setLocalModelCacheDir(undefined)
  embedding.setHfEndpoint(undefined)
})

/** Send the real client through a loopback KnowledgeService. Only the Hub
 * responses are fixtures. All tokenizer probes use the real JS worker. */
async function mount(firstTransfer?: ReadableStream<Uint8Array>) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-hf-api-'))
  vi.stubEnv('DSH_HOME', root)
  const cache = join(root, 'models')
  const start = async () => {
    const ctx = new Context()
    const registered = new Set<WebRoute>()
    ctx.provide('webServer', {
      host: '127.0.0.1',
      register(route: WebRoute) {
        registered.add(route)
        return () => { registered.delete(route) }
      },
    })
    const plugin = await ctx.plugin(KnowledgeService, { ...Config(), localModelCacheDir: cache, hfEndpoint: hub })
    const service = ctx.get('knowledge') as KnowledgeService
    await service.whenReady()
    const route = [...registered].find(item => item.kind === 'prefix' && item.path === '/knowledge')
    if (route?.kind !== 'prefix') throw new Error('KnowledgeService did not register /knowledge')
    return { plugin, route, service }
  }
  let host = await start()
  const server = createServer((req, res) => { void host.route.handler(req, res) })
  // OS-assigned ports can overlap Fetch's blocked ports on Windows. Bind
  // directly in the dynamic range and retry only a busy or reserved port.
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), '127.0.0.1')
      await once(server, 'listening')
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 15 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
    }
  }
  onTestFinished(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await host.plugin.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP address')
  const origin = 'http://127.0.0.1:' + address.port
  const nativeFetch = globalThis.fetch
  const requests: string[] = []
  let offline = false
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('/knowledge/')) return nativeFetch(origin + url, init)
    requests.push(url)
    if (!offline && firstTransfer && requests.length === 1) return new Response(firstTransfer)
    if (!offline && url === hub + '/' + id + '/resolve/main/tokenizer_config.json') return Response.json({ unk_token: '[UNK]' })
    if (!offline && url === hub + '/' + id + '/resolve/main/tokenizer.json') return Response.json(definition)
    throw new Error('Unplanned network request')
  })
  return {
    api: new KnowledgeApi(), cache, requests, service: host.service,
    async restartOffline() {
      offline = true
      await host.plugin.dispose()
      host = await start()
    },
    async invalid(path: string, body?: unknown, method = 'POST') {
      const response = await nativeFetch(origin + '/knowledge/local-models/' + path, {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    },
  }
}

describe('Hugging Face management HTTP contract', () => {
  it('prevents a cache switch before the pending registry write has reached a downloader', async () => {
    const { service, cache } = await mount()
    const pending = service.registerCustomLocalModel(id, 'tokenizer')
    const target = join(cache, '..', 'other')
    await expect(service.migrateLocalModels(target)).rejects.toThrow('模型正在下载或验证')
    await expect(service.setConfig({ localModelCacheDir: target })).rejects.toThrow('模型正在下载或验证')
    await pending
    await service.cancelLocalModel(id, 'tokenizer')
    expect(service.getConfig().localModelCacheDir).toBe(cache)
  })

  it('rejects an invalid download source before saving or making requests', async () => {
    const { api, requests } = await mount()
    for (const hfEndpoint of ['http://remote.example', 'https://mirror.example/path?q=x', 'not-a-url']) {
      await expect(api.setConfig({ hfEndpoint })).rejects.toThrow()
      expect((await api.getConfig()).hfEndpoint).toBe(hub)
    }
    expect(requests).toHaveLength(0)
  })

  it('reopens only the requested tokenizer after restart and keeps same-ID weights separate', async () => {
    const { api, cache, requests, restartOffline, invalid } = await mount()
    // Stub only the ONNX download. Native scoring is covered by smoke-hf-local.
    const load = vi.spyOn(embedding, 'loadLocalModel').mockResolvedValue(undefined)
    const [encoder, tokenizer] = await Promise.all([
      api.registerCustomLocalModel('  ' + id + ' ', 'embedding'),
      api.registerCustomLocalModel(id, 'tokenizer'),
    ])
    expect(encoder).toMatchObject({ id, kind: 'embedding', pooling: 'mean', support: 'experimental' })
    expect(tokenizer).toMatchObject({ id, kind: 'tokenizer' })
    expect(load).toHaveBeenCalledOnce()
    await vi.waitFor(async () => {
      const item = (await api.listLocalModels()).find(model => model.id === id && model.kind === 'tokenizer')
      expect(item, item?.message).toMatchObject({ status: 'ready', health: 'healthy' })
    }, { timeout: 8000, interval: 30 })
    expect(requests).toEqual(['tokenizer_config.json', 'tokenizer.json'].map(file => hub + '/' + id + '/resolve/main/' + file))
    await mkdir(join(cache, id), { recursive: true })
    const sentinel = join(cache, id, 'config.json')
    await writeFile(sentinel, '{}')
    await restartOffline()
    expect((await api.listLocalModels()).filter(model => model.id === id)).toHaveLength(2)
    expect(await api.selfTestLocalModel(id, 'tokenizer')).toMatchObject({ status: 'ready', health: 'healthy' })
    expect(await api.tokenizeLocalText(id, '知识 A')).toEqual({ count: 2, ids: [2, 1], tokens: ['知识', 'A'], truncated: false })
    await invalid('custom', { id, kind: 'reranking' })
    await invalid('remove?kind=reranking&model=' + encodeURIComponent(id), undefined, 'DELETE')
    expect(await api.cancelLocalModel(id, 'tokenizer')).toMatchObject({ status: 'ready' })
    expect(await api.removeLocalModel(id, 'tokenizer')).toMatchObject({ kind: 'tokenizer', status: 'not_downloaded' })
    await invalid('tokenize', { id, text: 'A' })
    expect(await readFile(sentinel, 'utf8')).toBe('{}')
    expect((await api.listLocalModels()).filter(model => model.id === id).map(model => model.kind)).toEqual(['embedding'])
    expect(await api.removeLocalModel(id)).toMatchObject({ kind: 'embedding' })
    await restartOffline()
    expect((await api.listLocalModels()).some(model => model.id === id)).toBe(false)
    expect(load).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
  }, 20_000)

  it('blocks migration mid-transfer and only cancels a tokenizer when the client supplies its kind', async () => {
    const cancelled = vi.fn()
    const transfer = new ReadableStream<Uint8Array>({ cancel: cancelled })
    const { api, cache, requests, invalid } = await mount(transfer)
    await api.registerCustomLocalModel(id, 'tokenizer')
    await vi.waitFor(() => expect(transfer.locked).toBe(true))
    await invalid('cancel?model=' + encodeURIComponent(id))
    await invalid('remove?model=' + encodeURIComponent(id), undefined, 'DELETE')
    await expect(api.migrateLocalModels(join(cache, '..', 'other'))).rejects.toThrow()
    expect(cancelled).not.toHaveBeenCalled()
    expect(await api.cancelLocalModel(id, 'tokenizer')).toMatchObject({ status: 'not_downloaded' })
    expect(cancelled).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
    await api.downloadLocalModel(id, 'tokenizer')
    await vi.waitFor(async () => {
      expect(await api.listLocalModels()).toContainEqual(expect.objectContaining({ id, kind: 'tokenizer', status: 'ready' }))
    }, { timeout: 8000, interval: 30 })
    expect(requests).toHaveLength(3)
  }, 15_000)

  it('retains v1 rerankers and defaults kindless registration to reranking', async () => {
    const { api, cache, requests, restartOffline } = await mount()
    const old = { id: 'example/legacy-model', addedAt: 100 }
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, registry), JSON.stringify({ schemaVersion: 1, rerankers: [old] }))
    const load = vi.spyOn(reranking, 'loadLocalReranker').mockRejectedValue(new Error('Offline test'))
    const result = await api.registerCustomLocalReranker(id)
    expect(result).toMatchObject({ id, kind: 'reranking' })
    await vi.waitFor(async () => {
      expect(await api.listLocalModels()).toContainEqual(expect.objectContaining({ id, kind: 'reranking', status: 'error' }))
    })
    await restartOffline()
    expect((await api.listLocalModels()).filter(model => model.support === 'experimental').map(model => model.id).sort())
      .toEqual([old.id, id].sort())
    expect(await api.removeLocalModel(id)).toMatchObject({ kind: 'reranking' })
    expect(JSON.parse(await readFile(join(cache, registry), 'utf8')).rerankers).toEqual([old])
    expect(load).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(0)
  })

  it.each([
    ['embedding', 'embeddings', '.staging'],
    ['reranking', 'rerankers', '.rerank-staging'],
  ] as const)('removes only the selected %s model after an interrupted promotion', async (kind, field, folder) => {
    const { api, cache, requests, restartOffline } = await mount()
    const file = (repo: string) => join(cache, folder, repo, 'onnx', 'model_quantized.onnx')
    const sibling = 'examples/another'
    for (const repo of [id, sibling]) {
      await mkdir(join(cache, folder, repo, 'onnx'), { recursive: true })
      await writeFile(file(repo), repo)
    }
    await writeFile(join(cache, registry), JSON.stringify({
      schemaVersion: 1, rerankers: [], [field]: [{ id, addedAt: 1 }, { id: sibling, addedAt: 2 }],
    }))
    await restartOffline()
    expect(await api.removeLocalModel(id, kind)).toMatchObject({ status: 'not_downloaded' })
    await expect(readFile(file(id))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(file(sibling), 'utf8')).toBe(sibling)
    const models = await api.listLocalModels()
    expect(models.some(model => model.id === id)).toBe(false)
    expect(models).toContainEqual(expect.objectContaining({ id: sibling, kind }))
    expect(requests).toHaveLength(0)
  })

  it.each([
    ['interrupted', '{"schemaVersion":1,"rerankers":['],
    ['newer', JSON.stringify({ schemaVersion: 2, rerankers: [], newerField: [id] })],
  ])('preserves the %s registry and keeps built-ins available after a failed write', async (_, contents) => {
    const { api, cache, requests } = await mount()
    const initial = await api.listLocalModels()
    const file = join(cache, registry)
    await mkdir(cache, { recursive: true })
    await writeFile(file, contents)
    expect(await api.listLocalModels()).toEqual(initial)
    await expect(api.registerCustomLocalModel(id, 'tokenizer')).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(contents)
    expect(await api.listLocalModels()).toEqual(initial)
    expect(requests).toHaveLength(0)
  })

  it('rejects ambiguous tasks, malformed IDs and oversized preview input before doing any work', async () => {
    const { api, cache, requests, invalid } = await mount()
    const initial = await api.listLocalModels()
    for (const input of [
      { id, kind: null }, { id, kind: 'embedding ' }, { id: 123, kind: 'tokenizer' },
      { id: '../bad', kind: 'tokenizer' }, { id: 'owner/NUL', kind: 'tokenizer' },
      { id: 'https://huggingface.co/owner/model', kind: 'embedding' }, { id: 'ocr/weights', kind: 'embedding' },
      { id: 'xenova/BGE-SMALL-ZH-V1.5', kind: 'reranking' },
    ]) await invalid('custom', input)
    await invalid('self-test', { id: initial[0].id, kind: 'unknown' })
    await invalid('remove?model=' + encodeURIComponent(initial[0].id) + '&kind=', undefined, 'DELETE')
    await invalid('tokenize', { id, text: 'A'.repeat(8193) })
    await invalid('tokenize', { id, text: ['A'] })
    expect(await api.listLocalModels()).toEqual(initial)
    await expect(readFile(join(cache, registry))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(requests).toHaveLength(0)
  })
})
