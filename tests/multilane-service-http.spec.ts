import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LOCAL_MODEL, KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import { knowledgeRoute } from '../src/knowledge/http.js'

const FAKE_WORKER = fileURLToPath(new URL('./fixtures/fake-embed-worker.mjs', import.meta.url))

const DEFAULT_CONFIG: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 6,
  searchMode: 'auto',
  similarityThreshold: 0,
  mmrDiversity: 0,
  rrfVectorWeight: 1,
  embeddingBatchSize: 32,
  siblingChunks: 1,
  localModelCacheDir: '',
  hfEndpoint: '',
  chunkStorePath: '',
  documentProcessorProvider: 'builtin',
  mineruApiKey: '',
  mineruApiHost: '',
  semanticChunk: false,
  semanticChunkThreshold: 0.75,
  chunkTokenLimit: 0,
  conflictStrategy: 'rename',
  urlRefreshHours: 0,
  imageCaptionProvider: 'off',
  imageCaptionModel: '',
  imageCaptionBaseUrl: '',
  imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true,
  autoRetrieve: true,
  autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function createFakeOvModel(root: string, name = 'ov-model'): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
  await writeFile(join(dir, 'openvino_model.bin'), 'weights-v1')
  await writeFile(join(dir, 'config.json'), JSON.stringify({ model_type: 'qwen3' }))
  await writeFile(join(dir, 'tokenizer_config.json'), JSON.stringify({ tokenizer_class: 'Qwen2Tokenizer' }))
  await writeFile(join(dir, 'tokenizer.json'), JSON.stringify({ version: '1.0' }))
  return dir
}

async function createFakePythonWrapper(root: string, options: { logFile?: string; pidFile?: string } = {}): Promise<string> {
  const script = join(root, 'fake-ov-python.sh')
  const envExports = [
    options.logFile ? `export FAKE_EMBED_LOG=${JSON.stringify(options.logFile)}` : '',
    options.pidFile ? `export FAKE_EMBED_PID_FILE=${JSON.stringify(options.pidFile)}` : '',
  ].filter(Boolean).join('\n')
  await writeFile(script, [
    '#!/bin/sh',
    envExports,
    'shift',
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_WORKER)} "$@"`,
  ].filter(Boolean).join('\n') + '\n')
  await chmod(script, 0o755)
  return script
}

async function mountHttpService(config: Partial<Config> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kb-multilane-svc-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  const routes: Array<{ handler: (req: IncomingMessage, res: ServerResponse) => void }> = []
  ctx.provide('webServer' as never, {
    register(route: { handler: (req: IncomingMessage, res: ServerResponse) => void }) {
      routes.push(route)
      return () => {}
    },
  })
  const fork = ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, ...config })
  await fork
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()

  const route = knowledgeRoute(service)
  const server = createServer((req, res) => {
    void route.handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('expected ephemeral TCP port')
  const baseUrl = `http://127.0.0.1:${address.port}`

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fork.dispose()
  }
  cleanups.push(stop)

  const request = async <T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; json: { ok: boolean; value?: T; error?: { code: string; message: string } } }> => {
    const response = await fetch(`${baseUrl}/knowledge${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
    const json = await response.json() as { ok: boolean; value?: T; error?: { code: string; message: string } }
    return { status: response.status, json }
  }

  return { root, ctx, service, request, stop }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

describe('MultiLaneEmbedder service wiring and /knowledge/embeddings/* HTTP routes', () => {
  it('keeps default local ONNX behavior when OpenVINO/CUDA runtime is not configured', async () => {
    const { request } = await mountHttpService({ embeddingProvider: 'local' })

    const status = await request<{ configured: string; layout: string; backend: string; lanes?: unknown[] }>('GET', '/embeddings/status')
    expect(status.status).toBe(200)
    expect(status.json.ok).toBe(true)
    expect(status.json.value).toEqual({ configured: 'cpu', layout: '', backend: 'onnx' })

    const mainGpu = await request<{ allowed: boolean; supported: boolean }>('POST', '/embeddings/main-gpu', { allowed: false })
    expect(mainGpu.status).toBe(200)
    expect(mainGpu.json.value).toEqual({ allowed: false, supported: false })

    const badMainGpu = await request('POST', '/embeddings/main-gpu', { allowed: 'nope' })
    expect(badMainGpu.status).toBe(400)
    expect(badMainGpu.json.error?.code).toBe('invalid_request')

    const startInteractive = await request<{ paused: boolean }>('POST', '/embeddings/interactive', { active: true })
    expect(startInteractive.status).toBe(200)
    expect(startInteractive.json.value).toEqual({ paused: false })

    const endInteractive = await request<{ resumed: boolean }>('POST', '/embeddings/interactive', { active: false })
    expect(endInteractive.status).toBe(200)
    expect(endInteractive.json.value).toEqual({ resumed: false })

    const badInteractive = await request('POST', '/embeddings/interactive', { active: 1 })
    expect(badInteractive.status).toBe(400)
    expect(badInteractive.json.error?.code).toBe('invalid_request')
  })

  it.skipIf(process.platform === 'win32')('wires MultiLaneEmbedder into indexing, KnowledgeSearch, interactive/status routes, and teardown on CPU', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-multilane-fixtures-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const modelDir = await createFakeOvModel(dir)
    const logFile = join(dir, 'worker.log')
    const pidFile = join(dir, 'worker.pids')
    const python = await createFakePythonWrapper(dir, { logFile, pidFile })

    const { service, request, stop } = await mountHttpService({
      embeddingProvider: 'local',
      localEmbeddingDevice: 'auto',
      localEmbeddingLanes: 'cpu:1',
      localEmbeddingMainGpu: false,
      ovModelDir: modelDir,
      ovPython: python,
      embeddingBatchSize: 2,
      chunkSize: 120,
      chunkOverlap: 0,
    })

    const initial = await request<{
      configured: string
      layout: string
      backend: string
      modelDir?: string
      mainGpuAllowed?: boolean
      interactivePaused?: boolean
      lanes?: Array<{ device: string; backend: string }>
    }>('GET', '/embeddings/status')
    expect(initial.status).toBe(200)
    expect(initial.json.value).toMatchObject({
      configured: 'auto',
      layout: 'cpu:1',
      backend: 'pool',
      modelDir,
      mainGpuAllowed: false,
      interactivePaused: false,
    })
    expect(initial.json.value?.lanes).toHaveLength(1)
    expect(initial.json.value?.lanes?.[0]).toMatchObject({ device: 'CPU', backend: 'openvino' })

    // Main-GPU toggle reports unsupported when no main lane is enabled.
    const mainGpu = await request<{ allowed: boolean; supported: boolean }>('POST', '/embeddings/main-gpu', { allowed: true })
    expect(mainGpu.status).toBe(200)
    expect(mainGpu.json.value).toEqual({ allowed: false, supported: false })

    // Index a multi-chunk document via runEmbeddingWindow + MultiLaneEmbedder.
    const base = await service.createBase({ name: 'multilane-cpu' })
    const content = Array.from({ length: 6 }, (_, i) => `Section ${i + 10}: alpine glacier telemetry report ${i + 10} for multi-lane CPU verification.`).join('\n\n')
    const doc = await service.addTextDocument({ baseId: base.id, title: 'Glacier Report', content })
    expect(doc.chunkCount).toBeGreaterThanOrEqual(3)
    expect(doc.embeddingError).toBeUndefined()

    const chunks = service.listChunks(doc.id)
    expect(chunks.length).toBe(doc.chunkCount)
    for (const chunk of chunks) {
      expect(chunk.embedding?.length).toBe(2)
      expect(chunk.embeddingModel).toMatch(new RegExp(`^local:${DEFAULT_LOCAL_MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@[a-f0-9]{64}$`))
    }

    // Stored chunks match the bound runtime key (no false staleness).
    const baseStats = service.stats(base.id)
    expect(baseStats.embedded).toBe(true)
    expect(baseStats.chunkCount).toBe(doc.chunkCount)
    expect(baseStats.staleEmbeddings).toBeUndefined()

    // Search exercises KnowledgeSearch -> runtimeFor -> MultiLaneEmbedder('query').
    const search = await request<{
      mode: string
      hits: Array<{ docId: string; vectorScore?: number }>
      retrieval: { vector: { attempted: boolean; succeeded: boolean; returnedCount: number } }
    }>('POST', '/search', { baseId: base.id, query: 'Section 12 alpine glacier telemetry', mode: 'vector', topK: 3 })
    expect(search.status).toBe(200)
    expect(search.json.value?.mode).toBe('vector')
    expect(search.json.value?.retrieval.vector.attempted).toBe(true)
    expect(search.json.value?.retrieval.vector.succeeded).toBe(true)
    expect(search.json.value?.hits.length).toBeGreaterThan(0)
    expect(search.json.value?.hits[0]?.docId).toBe(doc.id)

    const afterWork = await request<{ texts?: number }>('GET', '/embeddings/status')
    expect(afterWork.json.value?.texts).toBeGreaterThanOrEqual(doc.chunkCount + 1)

    // Interactive preemption & resume routes toggle the active MultiLaneEmbedder.
    const pause = await request<{ paused: boolean }>('POST', '/embeddings/interactive', { active: true })
    expect(pause.status).toBe(200)
    expect(pause.json.value).toEqual({ paused: true })
    expect((await request<{ interactivePaused?: boolean }>('GET', '/embeddings/status')).json.value?.interactivePaused).toBe(true)

    const resume = await request<{ resumed: boolean }>('POST', '/embeddings/interactive', { active: false })
    expect(resume.status).toBe(200)
    expect(resume.json.value).toEqual({ resumed: true })
    expect((await request<{ interactivePaused?: boolean }>('GET', '/embeddings/status')).json.value?.interactivePaused).toBe(false)

    // Teardown disposes MultiLaneEmbedder and terminates its spawned CPU worker process.
    const pids = (await readFile(pidFile, 'utf8')).trim().split('\n').map(Number).filter(Number.isFinite)
    expect(pids.length).toBeGreaterThan(0)
    await stop()
    await vi.waitFor(() => {
      expect(pids.every(pid => !isPidAlive(pid))).toBe(true)
    }, { timeout: 5_000 })
  }, 15_000)

  it.skipIf(process.platform === 'win32')('supports /embeddings/main-gpu, CUDA runtime registration, OCR activity state, and config transitions on CPU', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-multilane-main-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ovModelDir = await createFakeOvModel(dir, 'ov-model')
    const cudaModelDir = await createFakeOvModel(dir, 'cuda-model')
    const python = await createFakePythonWrapper(dir)
    // Inject trusted CUDA runtime env pointing to the CPU fake worker (zero GPU usage).
    vi.stubEnv('DSH_KNOWLEDGE_CUDA_PYTHON', python)
    vi.stubEnv('DSH_KNOWLEDGE_CUDA_MODEL_DIR', cudaModelDir)

    const { service, request } = await mountHttpService({
      embeddingProvider: 'local',
      localEmbeddingDevice: 'auto',
      localEmbeddingLanes: 'main,cpu:1',
      localEmbeddingMainGpu: true,
      localEmbeddingMainGpuMinFreeMiB: 0,
      ovModelDir,
      ovPython: python,
    })

    const status = await request<{
      backend: string
      mainGpuAllowed?: boolean
      ocrActive?: boolean
      lanes?: Array<{ device: string; backend: string }>
    }>('GET', '/embeddings/status')
    expect(status.status).toBe(200)
    expect(status.json.value?.backend).toBe('pool')
    expect(status.json.value?.mainGpuAllowed).toBe(true)
    expect(status.json.value?.lanes?.map(l => `${l.device}:${l.backend}`)).toEqual(['GPU.1:cuda', 'CPU:openvino'])

    // Park and resume the discrete-GPU lane via POST /knowledge/embeddings/main-gpu.
    const park = await request<{ allowed: boolean; supported: boolean }>('POST', '/embeddings/main-gpu', { allowed: false })
    expect(park.status).toBe(200)
    expect(park.json.value).toEqual({ allowed: false, supported: true })
    expect((await request<{ mainGpuAllowed?: boolean }>('GET', '/embeddings/status')).json.value?.mainGpuAllowed).toBe(false)

    const unpark = await request<{ allowed: boolean; supported: boolean }>('POST', '/embeddings/main-gpu', { allowed: true })
    expect(unpark.status).toBe(200)
    expect(unpark.json.value).toEqual({ allowed: true, supported: true })
    expect((await request<{ mainGpuAllowed?: boolean }>('GET', '/embeddings/status')).json.value?.mainGpuAllowed).toBe(true)

    // OCR activity listener state flows into the active MultiLaneEmbedder.
    await service.setEmbeddingOcrActive(true, 'cold')
    expect((await request<{ ocrActive?: boolean }>('GET', '/embeddings/status')).json.value?.ocrActive).toBe(true)
    await service.setEmbeddingOcrActive(false, 'cold')
    expect((await request<{ ocrActive?: boolean }>('GET', '/embeddings/status')).json.value?.ocrActive).toBe(false)

    // Config validation: reject untrusted ovPython override, invalid lanes, and disabled main-only layout.
    await expect(service.setConfig({ ovPython: '/tmp/untrusted-python' })).rejects.toThrow(/host profile/)
    await expect(service.setConfig({ localEmbeddingLanes: 'cpu:17' })).rejects.toThrow(/localEmbeddingLanes/)
    await expect(service.setConfig({ localEmbeddingLanes: 'main', localEmbeddingMainGpu: false })).rejects.toThrow(/main GPU/)

    // Switch to single-device IgpuEmbedder ('igpu'), then back to default ONNX ('cpu').
    await service.setConfig({ localEmbeddingDevice: 'igpu' })
    expect((await request<{ backend: string; configured: string }>('GET', '/embeddings/status')).json.value).toMatchObject({
      backend: 'openvino',
      configured: 'igpu',
    })

    await service.setConfig({ localEmbeddingDevice: 'cpu' })
    expect((await request<{ backend: string; configured: string }>('GET', '/embeddings/status')).json.value).toMatchObject({
      backend: 'onnx',
      configured: 'cpu',
    })
  }, 15_000)

  it.skipIf(process.platform === 'win32')('defaults empty localEmbeddingLanes to auto when localEmbeddingDevice is auto and wires releaseIdleOcr', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-multilane-auto-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ovModelDir = await createFakeOvModel(dir)
    const python = await createFakePythonWrapper(dir)

    const { service, request } = await mountHttpService({
      embeddingProvider: 'local',
      localEmbeddingDevice: 'auto',
      localEmbeddingLanes: '',
      localEmbeddingMainGpu: false,
      ovModelDir,
      ovPython: python,
    })

    const status = await request<{ configured: string; layout: string; backend: string; lanes?: Array<{ device: string }> }>('GET', '/embeddings/status')
    expect(status.status).toBe(200)
    expect(status.json.value).toMatchObject({
      configured: 'auto',
      layout: 'auto',
      backend: 'pool',
    })
    expect(status.json.value?.lanes?.some(lane => lane.device === 'CPU')).toBe(true)

    // Verify releaseIdleOcr hook is wired on the active MultiLaneEmbedder and returns false cleanly when no Ovis worker is resident.
    const embedder = (service as unknown as { localEmbedder?: { options?: { releaseIdleOcr?: (needed: () => boolean) => Promise<boolean> } } }).localEmbedder
    expect(typeof embedder?.options?.releaseIdleOcr).toBe('function')
    await expect(embedder!.options!.releaseIdleOcr!(() => true)).resolves.toBe(false)
  }, 15_000)
})
