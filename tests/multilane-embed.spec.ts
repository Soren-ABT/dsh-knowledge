import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IgpuEmbedder } from '../src/knowledge/igpu-embed.js'
import { cudaRuntime, MAIN_GPU_MEMORY_CACHE_MS, MultiLaneEmbedder, parseAllowedCpus, resolveEmbeddingCpuTopology, resolveEmbeddingLaneDescriptors, shouldPreemptForProvider } from '../src/knowledge/multilane-embed.js'

const workerPath = fileURLToPath(new URL('./fixtures/fake-embed-worker.mjs', import.meta.url))

const roots: string[] = []
const pools: MultiLaneEmbedder[] = []

async function poolFor(lanes: string, options: {
  modelDir?: string
  timeoutMs?: number
  python?: string
  env?: NodeJS.ProcessEnv
  cores?: number
  cpuInstances?: number
  cpuThreads?: number
  cpuReserve?: number
  cpuAffinity?: boolean
  mainGpu?: boolean
  mainGpuMinFreeMiB?: number
  freeMainGpuMemory?: () => Promise<number>
  releaseIdleOcr?: (stillNeeded: () => boolean) => Promise<boolean>
  cuda?: { python: string; workerPath: string; modelDir: string; batchSize?: number; workers?: number }
  warnings?: string[]
  npuAvailable?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-multilane-'))
  roots.push(root)
  const log = join(root, 'batches.log')
  const pids = join(root, 'pids.log')
  const pool = new MultiLaneEmbedder({
    python: options.python ?? process.execPath,
    cuda: options.cuda,
    modelDir: options.modelDir ?? root,
    workerPath,
    lanes,
    cores: options.cores ?? 24,
    cpuInstances: options.cpuInstances,
    cpuThreads: options.cpuThreads,
    cpuReserve: options.cpuReserve,
    // Hermetic tests must not require taskset ranges that match the host core
    // count; production defaults to affinity on.
    cpuAffinity: options.cpuAffinity ?? false,
    mainGpu: options.mainGpu,
    // Tests must never call the host's nvidia-smi; admission-specific tests
    // opt in with a fake query.
    mainGpuMinFreeMiB: options.mainGpuMinFreeMiB ?? 0,
    freeMainGpuMemory: options.freeMainGpuMemory,
    releaseIdleOcr: options.releaseIdleOcr,
    npuAvailable: options.npuAvailable,
    timeoutMs: options.timeoutMs ?? 5_000,
    logger: {
      warn: message => { options.warnings?.push(message) },
      info: () => {},
    },
    env: { ...process.env, ...options.env, FAKE_EMBED_LOG: log, FAKE_EMBED_PID_FILE: pids },
  })
  pools.push(pool)
  return { pool, root, log, pids }
}

interface RecordedBatch {
  device: string
  modelDir: string | null
  texts: string[]
  allowMainGpu: string | null
  threads: string | null
  ompThreads: string | null
}

function batches(log: string): RecordedBatch[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as RecordedBatch)
}

function recordedTexts(log: string): RecordedBatch[] {
  return batches(log).filter(batch => batch.texts.every(text => text.startsWith('text-')))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('resolveEmbeddingLaneDescriptors', () => {
  it('resolves auto, explicit, empty, and single-device topologies', () => {
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'auto', cores: 24, cpuReserve: 4, mainGpu: true, npuAvailable: true }).map(lane => lane.device))
      .toEqual(['GPU.0', 'NPU', 'GPU.1', 'CPU', 'CPU', 'CPU', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'auto', cores: 24, cpuReserve: 4, mainGpu: false, npuAvailable: false }).map(lane => lane.device))
      .toEqual(['GPU.0', 'CPU', 'CPU', 'CPU', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'cpu:3', cores: 24 }).map(lane => lane.device))
      .toEqual(['CPU', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: '' })).toEqual([])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'npu', device: 'cpu', cpuInstances: 1 }).map(lane => lane.kind))
      .toEqual(['cpu'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'npu', device: 'igpu' }).map(lane => lane.device))
      .toEqual(['GPU.0'])
  })

  it('adds the main GPU only when enabled and keeps explicit device modes off GPU.1', () => {
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'main', mainGpu: true }).map(lane => lane.device)).toEqual(['GPU.1'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'gpu1', mainGpu: true }).map(lane => lane.device)).toEqual(['GPU.1'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'main', mainGpu: false })).toEqual([])
    for (const device of ['cpu', 'igpu', 'npu'] as const) {
      expect(resolveEmbeddingLaneDescriptors({ lanes: 'main,cpu', device, mainGpu: true }).some(lane => lane.kind === 'main')).toBe(false)
    }
  })

  it('keeps sparse Linux affinity and single-core quotas inside the allowed set', () => {
    expect(parseAllowedCpus('4-6,9,15-16')).toEqual([4, 5, 6, 9, 15, 16])
    expect(parseAllowedCpus('8-6')).toEqual([])
    expect(resolveEmbeddingCpuTopology({ cores: 1 })).toEqual({ count: 1, threads: 1, budget: 1, offset: 0 })
  })

  it('sizes CPU workers from cores minus the reserve and honors overrides', () => {
    expect(resolveEmbeddingCpuTopology({ cores: 24, reserve: 4, threads: 4 })).toEqual({ count: 5, threads: 4, budget: 20, offset: 4 })
    expect(resolveEmbeddingCpuTopology({ cores: 24, reserve: 4, threads: 4, instances: 2 })).toEqual({ count: 2, threads: 4, budget: 20, offset: 4 })
    // Never exceed the thread budget even when the override asks for more.
    expect(resolveEmbeddingCpuTopology({ cores: 24, reserve: 4, threads: 4, instances: 8 })).toEqual({ count: 5, threads: 4, budget: 20, offset: 4 })
    expect(resolveEmbeddingCpuTopology({ cores: 24, reserve: 4, threads: 8 })).toEqual({ count: 2, threads: 8, budget: 20, offset: 4 })
    expect(resolveEmbeddingCpuTopology({ cores: 24, reserve: 0, threads: 4 })).toEqual({ count: 6, threads: 4, budget: 24, offset: 0 })
    expect(resolveEmbeddingCpuTopology({ cores: 64, reserve: 4, threads: 4 })).toEqual({ count: 15, threads: 4, budget: 60, offset: 4 })
    // Tiny/over-reserved hosts still get one worker with at least two threads.
    expect(resolveEmbeddingCpuTopology({ cores: 2, reserve: 64, threads: 4 })).toEqual({ count: 1, threads: 2, budget: 2, offset: 0 })

    const cpus = resolveEmbeddingLaneDescriptors({ lanes: 'auto', cores: 24, cpuReserve: 4, mainGpu: false, npuAvailable: false })
      .filter(lane => lane.kind === 'cpu')
    expect(cpus).toHaveLength(5)
    expect(cpus.every(lane => lane.threads === 4)).toBe(true)
    expect(cpus.reduce((sum, lane) => sum + (lane.threads ?? 0), 0)).toBe(20)
    // Disjoint CPU sets leave the first 4 cores for the system; without this
    // every OpenVINO worker pins its threads to cores 0-3 and the pool stalls.
    expect(cpus.map(lane => lane.affinity)).toEqual(['4-7', '8-11', '12-15', '16-19', '20-23'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'auto', cores: 24, cpuReserve: 4, cpuAffinity: false, mainGpu: false, npuAvailable: false })
      .filter(lane => lane.kind === 'cpu').every(lane => lane.affinity === undefined)).toBe(true)
  })
})

describe('MultiLaneEmbedder', () => {
  it('drains a bulk call through every lane with 8/1 batch caps and preserves order', async () => {
    const { pool, root, log } = await poolFor('igpu,npu,cpu:2')
    const texts = Array.from({ length: 20 }, (_, index) => `text-${index}`)
    const vectors = await pool.embed(texts)
    expect(vectors.map(vector => vector[0])).toEqual(texts.map((_, index) => index + 1))

    const seen = recordedTexts(log)
    expect(seen.some(batch => batch.device === 'igpu' && batch.texts.length === 8)).toBe(true)
    expect(seen.some(batch => batch.device === 'npu')).toBe(true)
    expect(seen.filter(batch => batch.device === 'npu').every(batch => batch.texts.length === 1)).toBe(true)
    expect(seen.some(batch => batch.device === 'cpu')).toBe(true)
    expect(seen.every(batch => batch.texts.length <= 8)).toBe(true)

    const status = pool.status()
    expect(status.modelDir).toBe(root)
    expect(status.configured).toBe('igpu,npu,cpu:2')
    expect(status.lanes.map(lane => lane.device)).toEqual(['GPU.0', 'NPU', 'CPU', 'CPU'])
    for (const lane of status.lanes) {
      expect(lane.enabled).toBe(true)
      expect(lane.qualified).toBe(true)
      expect(lane.completed).toBeGreaterThan(0)
      expect(lane.pending).toBe(0)
    }
    expect(status.texts).toBe(20)
    expect(status.throughput).toBeGreaterThan(0)
    expect(status.lastDevice).toBeDefined()
  }, 15_000)

  it('groups similarly sized rows for padded inference and returns results in request order', async () => {
    const { pool, log } = await poolFor('igpu')
    const texts = Array.from({ length: 16 }, (_, i) => 'text-' + i + (i % 2 === 0 ? '界'.repeat(300) : ''))
    const vectors = await pool.embed(texts)
    expect(vectors.map(row => row[0])).toEqual(texts.map((_, i) => i + 1))
    expect(recordedTexts(log).map(batch => batch.texts)).toEqual([
      texts.filter((_, i) => i % 2 === 0), texts.filter((_, i) => i % 2 === 1),
    ])
  })

  it.each(['cpu:1', 'cpu:3', 'main'])('settles cold and warm tool writes under a local chat hold on %s', async lanes => {
    const { pool, pids } = await poolFor(lanes)
    pool.preemptForInteractive()
    const first = pool.embed(['first write'])
    pool.setToolWriteActive(true)
    expect(await first).toHaveLength(1)
    expect(await pool.embed(['second write'])).toHaveLength(1)
    expect(readFileSync(pids, 'utf8').trim().split(/\s+/)).toHaveLength(1)
    pool.setToolWriteActive(false)
    expect(pool.status().interactivePaused).toBe(true)
    const paused = pool.embed(['ordinary work'])
    const state = await Promise.race([paused.then(() => 'completed'), new Promise(resolve => setTimeout(() => resolve('held'), 80))])
    pool.resumeAfterInteractive()
    expect(state).toBe('held')
    expect(await paused).toHaveLength(1)
  }, 10000)

  it('parks cold bulk startup and initializes just one CPU lane for a query', async () => {
    const { pool, pids } = await poolFor('cpu:4')
    pool.preemptForInteractive()
    const owner = new AbortController()
    const bulk = pool.embed(['cold bulk'], 'bulk', owner.signal)
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(existsSync(pids)).toBe(false)
    owner.abort()
    await expect(bulk).rejects.toMatchObject({ name: 'AbortError' })
    expect(await pool.embed(['cold query'], 'query')).toHaveLength(1)
    expect(readFileSync(pids, 'utf8').trim().split(/\s+/)).toHaveLength(1)
    pool.resumeAfterInteractive()
    expect(await pool.embed(Array(96).fill('resumed'))).toHaveLength(96)
  })

  it('counts only surviving requests in the device and pool throughput windows', async () => {
    const { pool } = await poolFor('cpu:1')
    const state = pool as unknown as {
      lanes: Array<{ completed: number; completionWindow: { count: number }[] }>
      completionWindow: { count: number }[]
      completeBatch(lane: unknown, jobs: unknown[], vectors: number[][]): void
    }
    const lane = state.lanes[0]!
    const live = { settled: false, results: [], done: 0, total: 2 }
    state.completeBatch(lane, [{ call: { settled: true }, index: 0 }, { call: live, index: 0 }], [[1, 0], [0, 1]])
    expect(lane.completed).toBe(1)
    expect(lane.completionWindow.map(entry => entry.count)).toEqual([1])
    expect(state.completionWindow.map(entry => entry.count)).toEqual([1])
  })

  it('cancels a sole cold owner immediately and allows fresh qualification', async () => {
    const { pool } = await poolFor('cpu:2')
    const owner = new AbortController()
    const first = pool.embed(['cold'], 'query', owner.signal)
    owner.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(await pool.embed(['new call'], 'query')).toHaveLength(1)
    expect(pool.status().lanes.every(lane => lane.enabled)).toBe(true)
  })

  it('keeps a single ingestion chunk parked and drops its queued work on abort', async () => {
    const { pool, log } = await poolFor('cpu:1')
    pool.setSearchActive(true)
    const controller = new AbortController()
    const ingest = pool.embed(['one import'], 'bulk', controller.signal)
    await pool.embed(['interactive'], 'query')
    controller.abort()
    await expect(ingest).rejects.toMatchObject({ name: 'AbortError' })
    pool.setSearchActive(false)
    await pool.embed(['after'])
    expect(recordedTexts(log).flatMap(row => row.texts)).not.toContain('one import')
  })

  it('preserves NPU priority after a prior query when search holds CPU bulk work', async () => {
    const { pool, log } = await poolFor('npu,cpu:1')
    await pool.embed(['text-1'], 'query')
    pool.setSearchActive(true)
    try {
      await pool.embed(['text-2'], 'query')
      await pool.embed(['text-3'], 'query')
      expect(recordedTexts(log).map(row => row.device)).toEqual(['npu', 'npu', 'npu'])
    } finally { pool.setSearchActive(false) }
  })

  it('prefers the admitted main GPU for queries and leaves the NPU available during OCR', async () => {
    const { pool, log } = await poolFor('auto', {
      npuAvailable: true, cpuInstances: 1,
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 8192,
    })
    await pool.embed(['text-1'], 'query')
    pool.setSearchActive(true)
    try {
      await pool.embed(['text-2'], 'query')
      pool.setOcrActive(true, 'cold')
      await pool.embed(['text-3'], 'query')
      expect(recordedTexts(log).map(row => row.device)).toEqual(['main', 'main', 'npu'])
    } finally {
      pool.setOcrActive(false)
      pool.setSearchActive(false)
    }
  })

  it('serves a query on the NPU while the main GPU is busy with bulk work', async () => {
    const { pool, log } = await poolFor('main,npu,cpu:1', { env: { FAKE_EMBED_HOLD_DEVICE: 'main' } })
    const bulk = pool.embed(['text-0__hold__'])
    try {
      await vi.waitFor(() => expect(recordedTexts(log)[0]?.device).toBe('main'))
      await pool.embed(['text-1'], 'query', AbortSignal.timeout(1000))
      expect(recordedTexts(log).map(row => row.device)).toEqual(['main', 'npu'])
    } finally {
      pool.pauseMainGpu()
      await bulk
    }
  })

  it('prefers the NPU for a single-text query without a main GPU', async () => {
    const { pool, log } = await poolFor('igpu,npu,cpu:1')
    const [vector] = await pool.embed(['text-42'], 'query')
    expect(vector?.[0]).toBe(43)

    const status = pool.status()
    expect(status.lanes.find(lane => lane.device === 'NPU')?.completed).toBe(1)
    expect(status.lanes.find(lane => lane.device === 'GPU.0')?.completed).toBe(0)
    expect(status.lanes.find(lane => lane.device === 'CPU')?.completed).toBe(0)
    const query = recordedTexts(log)
    expect(query).toHaveLength(1)
    expect(query[0]?.device).toBe('npu')
  })

  it('disables a failing lane and requeues its texts once to a live lane', async () => {
    const { pool } = await poolFor('igpu,cpu:1')
    const [vector] = await pool.embed(['__fail_igpu__ text-7'])
    expect(vector?.[0]).toBe(8)

    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(false)
    expect(igpu?.qualified).toBe(false)
    expect(igpu?.lastError).toContain('fake igpu failure')
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.enabled).toBe(true)
    expect(cpu?.completed).toBe(1)

    // The surviving lane keeps serving later calls.
    const [next] = await pool.embed(['text-2'])
    expect(next?.[0]).toBe(3)
  })

  it('disables a lane that fails qualification and keeps the remaining lanes', async () => {
    const { pool } = await poolFor('igpu,cpu:1', { env: { FAKE_EMBED_DISABLE_DEVICE: 'igpu' } })
    const [vector] = await pool.embed(['text-3'])
    expect(vector?.[0]).toBe(4)
    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(false)
    expect(igpu?.qualified).toBe(false)
    expect(igpu?.lastError).toBeDefined()
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.enabled).toBe(true)
    expect(cpu?.completed).toBe(1)
  }, 10_000)

  it('treats a lane timeout as a failure and retries on another lane', async () => {
    const { pool } = await poolFor('npu,cpu:1', { timeoutMs: 600 })
    const [vector] = await pool.embed(['__hang_npu__ text-5'])
    expect(vector?.[0]).toBe(6)
    const npu = pool.status().lanes.find(lane => lane.device === 'NPU')
    expect(npu?.enabled).toBe(false)
    expect(npu?.lastError).toContain('timed out')
  }, 10_000)

  it('rejects when the last lane fails', async () => {
    const { pool } = await poolFor('igpu')
    await expect(pool.embed(['__fail_igpu__ text-1'])).rejects.toThrow('fake igpu failure')
    expect(pool.status().lanes[0]?.enabled).toBe(false)
    // A later call must not wait for a lane that no longer exists.
    await expect(pool.embed(['text-2'])).rejects.toThrow('no live lanes')
  })

  it('reports a clear error when no lane can start', async () => {
    const { pool } = await poolFor('cpu:1', { python: join(tmpdir(), 'dsh-multilane-missing-python') })
    await expect(pool.embed(['text-1'])).rejects.toThrow('multi-lane embedding is unavailable')
    expect(pool.status().lanes[0]?.enabled).toBe(false)
  }, 10_000)

  it('keeps worker handles for a second stop after an unconfirmed exit', async () => {
    const { pool } = await poolFor('igpu')
    const lane = (pool as unknown as { lanes: Array<{ worker: { dispose(): Promise<void> } }> }).lanes[0]!
    const stop = vi.spyOn(lane.worker, 'dispose').mockRejectedValueOnce(new Error('still stopping'))
    await expect(pool.dispose()).rejects.toThrow('still stopping')
    await expect(pool.embed(['text-1'])).rejects.toThrow('disposed')
    await pool.dispose()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('retains the CUDA-only CPU reference until a retry confirms shutdown', async () => {
    const { pool, pids } = await poolFor('main', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      freeMainGpuMemory: async () => 16000,
    })
    const dispose = IgpuEmbedder.prototype.dispose
    let stops = 0
    const stop = vi.spyOn(IgpuEmbedder.prototype, 'dispose').mockImplementation(async function (this: IgpuEmbedder) {
      if (this.status().device === 'cpu' && ++stops <= 2) throw new Error('reference still stopping')
      await dispose.call(this)
    })
    try {
      await expect(pool.embed(['text-1'])).rejects.toThrow('reference still stopping')
      await expect(pool.dispose()).rejects.toThrow('reference still stopping')
      await pool.dispose()
      expect(stops).toBe(3)
      for (const pid of readFileSync(pids, 'utf8').trim().split('\n').map(Number)) expect(isAlive(pid)).toBe(false)
    } finally { stop.mockRestore() }
  })

  it('kills every lane child on dispose and rejects later work', async () => {
    const { pool, pids } = await poolFor('igpu,npu,cpu:2')
    await pool.embed(['text-1', 'text-2'])
    const children = readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number)
    expect(children.length).toBeGreaterThanOrEqual(4)
    expect(children.every(isAlive)).toBe(true)

    await pool.dispose()
    for (const pid of children) expect(isAlive(pid)).toBe(false)
    expect(pool.status().lanes).toEqual([])
    await expect(pool.embed(['text-3'])).rejects.toThrow('disposed')
  }, 15_000)

  it('does not starve the main lane when other lanes drain the queue', async () => {
    const { pool } = await poolFor('main,cpu:2')
    const texts = Array.from({ length: 80 }, (_, index) => `text-${index}`)
    const vectors = await pool.embed(texts)
    expect(vectors).toHaveLength(80)
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(true)
    expect(main?.qualified).toBe(true)
    expect(main?.batches ?? 0).toBeGreaterThan(0)
    expect(main?.completed ?? 0).toBeGreaterThan(0)
  }, 20_000)

  it('keeps the main lane fed across sequential producer batches', async () => {
    const { pool } = await poolFor('main,cpu:2')
    for (let callIndex = 0; callIndex < 20; callIndex += 1) {
      const texts = Array.from({ length: 32 }, (_, index) => `text-${callIndex * 32 + index}`)
      await pool.embed(texts)
    }
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(true)
    expect(main?.batches ?? 0).toBeGreaterThan(0)
    expect(main?.completed ?? 0).toBeGreaterThan(0)
  }, 30_000)

  it('gives an idle main GPU time to renew admission for isolated queries and small batches', async () => {
    let free = 8192
    const probe = vi.fn(async () => free)
    const { pool, log } = await poolFor('main,cpu:1', { mainGpuMinFreeMiB: 2048, freeMainGpuMemory: probe })
    await pool.embed(['text-0'])
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(Date.now() + MAIN_GPU_MEMORY_CACHE_MS + 1)
      await pool.embed(['text-1'], 'query')
      clock.mockReturnValue(Date.now() + MAIN_GPU_MEMORY_CACHE_MS + 1)
      await pool.embed(['text-2', 'text-3'])
      free = 64
      clock.mockReturnValue(Date.now() + MAIN_GPU_MEMORY_CACHE_MS + 1)
      await pool.embed(['text-4'], 'query')
      expect(probe).toHaveBeenCalledTimes(5)
      expect(recordedTexts(log).map(row => row.device)).toEqual(['main', 'main', 'main', 'cpu'])
    } finally { clock.mockRestore() }
  })

  it('keeps CPU queries and bulk work moving during a stalled GPU admission refresh', async () => {
    let free = Promise.resolve(8192)
    const probe = vi.fn(() => free)
    const { pool, log } = await poolFor('main,cpu:1', { mainGpuMinFreeMiB: 2048, freeMainGpuMemory: probe })
    await pool.embed(['text-0'])
    let release!: (value: number) => void
    free = new Promise(resolve => { release = resolve })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MAIN_GPU_MEMORY_CACHE_MS + 1)
    try {
      pool.setSearchActive(true)
      try { await pool.embed(['text-1'], 'query', AbortSignal.timeout(1000)) }
      finally { pool.setSearchActive(false) }
      await pool.embed(['text-2'], 'bulk', AbortSignal.timeout(1000))
      expect(probe).toHaveBeenCalledTimes(3)
      expect(recordedTexts(log).map(row => row.device)).toEqual(['main', 'cpu', 'cpu'])
    } finally {
      clock.mockRestore()
      release(8192)
    }
  })

  it('bounds a wedged free-memory probe instead of parking the main lane forever', async () => {
    const { pool } = await poolFor('main,cpu:1', {
      mainGpuMinFreeMiB: 2048,
      freeMainGpuMemory: () => new Promise<number>(() => {}),
    })
    const [vector] = await pool.embed(['text-1'])
    expect(vector?.[0]).toBe(2)
    const status = pool.status()
    const main = status.lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(true)
    expect(main?.blockedReason).toContain('did not answer')
    expect(status.lanes.find(lane => lane.device === 'CPU')?.completed).toBe(1)
  }, 20_000)

  it.each([false, true])('calibrates the sibling int8 model when the main IR cannot compile (deferred %s)', async deferred => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-multilane-fallback-'))
    roots.push(root)
    const configured = join(root, 'model')
    const int8 = join(root, 'model-int8')
    await mkdir(configured, { recursive: true })
    await mkdir(int8, { recursive: true })
    await writeFile(join(int8, 'openvino_model.xml'), '<net/>')
    for (const file of ['config.json', 'tokenizer_config.json', 'tokenizer.json']) await writeFile(join(int8, file), '{ "fixture": true }')
    await writeFile(join(int8, 'openvino_model.bin'), 'weights')
    const warnings: string[] = []
    let free = 64
    const { pool, log } = await poolFor(deferred ? 'main' : 'main,cpu:1', {
      ...(deferred && { mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => free }),
      modelDir: configured,
      warnings,
      env: { FAKE_EMBED_FAIL_MODEL_BASENAME: 'model' },
    })
    if (deferred) {
      await expect(pool.embed(['text-1'])).rejects.toThrow('reserve')
      free = 6144
      pool.setOcrActive(true)
      pool.setOcrActive(false)
    }
    const [vector] = await pool.embed(['text-1'])
    expect(vector?.[0]).toBe(2)
    const status = pool.status()
    const main = status.lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(true)
    expect(main?.qualified).toBe(true)
    expect(main?.modelDir).toBe(int8)
    expect(main?.cosine).toBeGreaterThan(0.99)
    expect(warnings.some(message => message.includes('failed to qualify') && message.includes('retrying with'))).toBe(true)
    expect(batches(log).some(batch => batch.device === 'main' && batch.modelDir === int8)).toBe(true)
  }, 15_000)

  it('reports the worker stderr in a disabled lane and its warning log', async () => {
    const warnings: string[] = []
    const { pool } = await poolFor('main,cpu:1', {
      warnings,
      env: { FAKE_EMBED_DISABLE_DEVICE: 'main', FAKE_EMBED_STDERR: '[GPU] Failed to select implementation for Convert_55219' },
    })
    const [vector] = await pool.embed(['text-1'])
    expect(vector?.[0]).toBe(2)
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(false)
    expect(main?.lastError).toContain('Convert_55219')
    expect(warnings.some(message => message.includes('embedding lane GPU.1 disabled:') && message.includes('Convert_55219'))).toBe(true)
  }, 15_000)

  it('runs the main GPU lane in its own worker with the opt-in env', async () => {
    const { pool, log, pids } = await poolFor('main')
    const [vector] = await pool.embed(['text-9'])
    expect(vector?.[0]).toBe(10)

    const status = pool.status()
    expect(status.lanes.map(lane => lane.device)).toEqual(['GPU.1'])
    expect(status.lanes[0]?.qualified).toBe(true)
    expect(status.mainGpuAllowed).toBe(true)
    const mainBatches = batches(log).filter(batch => batch.device === 'main')
    expect(mainBatches.length).toBeGreaterThan(0)
    expect(mainBatches.every(batch => batch.allowMainGpu === '1')).toBe(true)
    expect(readFileSync(pids, 'utf8').split('\n').filter(Boolean)).toHaveLength(1)
  }, 10_000)

  it('does not spawn the main GPU lane when localEmbeddingMainGpu is false', async () => {
    const direct = await poolFor('main', { mainGpu: false })
    await expect(direct.pool.embed(['text-1'])).rejects.toThrow('not configured with any lanes')
    expect(direct.pool.status().lanes).toEqual([])

    const auto = await poolFor('auto', { mainGpu: false, npuAvailable: false, cores: 8, cpuReserve: 4 })
    await auto.pool.embed(['text-1'])
    expect(auto.pool.status().lanes.map(lane => lane.device)).toEqual(['GPU.0', 'CPU'])
  }, 10_000)

  it('sizes CPU lanes to cores minus the reserve and passes thread env', async () => {
    const { pool, log } = await poolFor('cpu', { cores: 24, cpuReserve: 4, cpuThreads: 4 })
    await pool.embed(Array.from({ length: 20 }, (_, index) => `text-${index}`))
    const cpus = pool.status().lanes.filter(lane => lane.device === 'CPU')
    expect(cpus).toHaveLength(5)
    expect(cpus.every(lane => lane.threads === 4)).toBe(true)
    const cpuBatches = recordedTexts(log).filter(batch => batch.device === 'cpu')
    expect(cpuBatches.length).toBeGreaterThan(0)
    expect(cpuBatches.every(batch => batch.threads === '4' && batch.ompThreads === '4')).toBe(true)
  }, 15_000)

  it('parks the main lane while paused and resumes it', async () => {
    const { pool } = await poolFor('main,cpu:1', { cores: 8, cpuReserve: 4, cpuThreads: 4 })
    await pool.embed(Array.from({ length: 16 }, (_, index) => `text-${index}`))
    const before = pool.status().lanes.find(lane => lane.device === 'GPU.1')!.completed
    const cpuBefore = pool.status().lanes.find(lane => lane.device === 'CPU')!.completed
    pool.pauseMainGpu()
    await pool.embed(['text-1'])
    let status = pool.status()
    expect(status.mainGpuAllowed).toBe(false)
    expect(status.lanes.find(lane => lane.device === 'GPU.1')?.completed).toBe(before)
    expect(status.lanes.find(lane => lane.device === 'CPU')?.completed).toBe(cpuBefore + 1)

    pool.resumeMainGpu()
    status = pool.status()
    expect(status.mainGpuAllowed).toBe(true)
    // The operator switch releases VRAM. A cold lane must requalify before
    // claiming another vector, even if the CPU drains the first wake.
    await pool.embed(['wake'])
    await vi.waitFor(() => expect(pool.status().lanes.find(lane => lane.device === 'GPU.1')?.calibrated).toBe(true))
    await pool.embed(Array.from({ length: 16 }, (_, index) => `text-${index}`))
    expect(pool.status().lanes.find(lane => lane.device === 'GPU.1')?.completed).toBeGreaterThan(before)
  }, 15_000)

  it('admits a cold GPU only after the reserve recovers and checks it against CPU', async () => {
    let free = 1
    const { pool, log } = await poolFor('main,cpu:1', { mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => free })
    await pool.embed(['text-1'])
    expect(batches(log).some(row => row.device === 'main')).toBe(false)
    free = 8192
    pool.setOcrActive(true)
    pool.setOcrActive(false)
    await pool.embed(['text-2', 'text-3'])
    await vi.waitFor(() => expect(pool.status().lanes[0]?.calibrated).toBe(true), { timeout: 4000 })
    await pool.embed(['text-4', 'text-5'])
    expect(pool.status().lanes[0]?.completed).toBeGreaterThan(0)
  }, 15_000)

  it('resubmits an oversized query intact without disabling the short NPU', async () => {
    const { pool, log } = await poolFor('cpu:1,npu')
    const text = 'text-8__long__' + '多言語'.repeat(220)
    expect((await pool.embed([text], 'query'))[0]?.[0]).toBe(9)
    const attempts = recordedTexts(log).filter(row => row.texts[0] === text)
    expect(attempts.map(row => row.device)).toEqual(['npu', 'cpu'])
    expect((await pool.embed(['text-9'], 'query'))[0]?.[0]).toBe(10)
    expect(pool.status().lanes.find(l => l.device === 'NPU')).toMatchObject({ enabled: true, completed: 1 })
  })

  it.each(['interactive', 'search'])('keeps the short NPU graph across %s CPU preemption', async kind => {
    const { pool, log } = await poolFor('cpu:1,npu', { env: { FAKE_EMBED_HOLD_DEVICE: 'cpu' } })
    await pool.embed(['warm'])
    const pending = pool.embed(['text-1__hold__'])
    // A short input may be claimed by either device. Queue a full-length
    // input as well so the CPU is guaranteed to be holding a batch.
    const full = pool.embed(['text-2__long____hold__'])
    await vi.waitFor(() => expect(recordedTexts(log).some(row => row.device === 'cpu')).toBe(true))
    if (kind === 'search') pool.setSearchActive(true)
    else pool.preemptForInteractive()
    try {
      await pool.embed(['text-3'])
    } finally {
      if (kind === 'search') pool.setSearchActive(false)
      else pool.resumeAfterInteractive()
    }
    await Promise.all([pending, full])
    const probe = 'text-8__long__'
    await pool.embed([probe], 'query')
    expect(recordedTexts(log).filter(row => row.texts.includes(probe)).map(row => row.device)).toEqual(['npu', 'cpu'])
  }, 15_000)

  it('recovers full-width NPU inference if the companion lane fails', async () => {
    const { pool, log } = await poolFor('igpu,npu')
    const text = 'text-8__long____fail_igpu__'
    expect((await pool.embed([text], 'query'))[0]?.[0]).toBe(9)
    expect(recordedTexts(log).map(row => row.device)).toEqual(['npu', 'igpu', 'npu'])
    expect(pool.status().lanes.find(l => l.device === 'NPU')).toMatchObject({ enabled: true, completed: 1 })
  }, 15_000)

  it('keeps a standalone NPU at full length', async () => {
    const { pool } = await poolFor('npu')
    expect((await pool.embed(['text-0__long__'], 'query'))[0]?.[0]).toBe(1)
  })

  it('uses an explicitly configured CUDA worker and rejects untrusted relative paths', async () => {
    expect(cudaRuntime(workerPath, { DSH_KNOWLEDGE_CUDA_PYTHON: 'python', DSH_KNOWLEDGE_CUDA_MODEL_DIR: '/m' })).toBeUndefined()
    expect(cudaRuntime(workerPath, { DSH_KNOWLEDGE_CUDA_PYTHON: '/bin/python', DSH_KNOWLEDGE_CUDA_MODEL_DIR: '/m' })?.batchSize).toBe(32)
    const { pool, log } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
    })
    const vectors = await pool.embed(Array.from({ length: 64 }, (_, index) => `text-${index}`))
    expect(vectors.map(v => v[0])).toEqual(Array.from({ length: 64 }, (_, i) => i + 1))
    expect(pool.status().lanes[0]).toMatchObject({ backend: 'cuda', calibrated: true })
    expect(recordedTexts(log).some(row => row.device === 'main' && row.texts.length === 32)).toBe(true)
  })

  it('calibrates each native replica and preserves request order across independent CUDA workers', async () => {
    const { pool } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native', batchSize: 16, workers: 2 },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 16384,
    })
    const vectors = await pool.embed(Array.from({ length: 96 }, (_, i) => `text-${i}`))
    expect(vectors.map(v => v[0])).toEqual(Array.from({ length: 96 }, (_, i) => i + 1))
    const replicas = pool.status().lanes.filter(lane => lane.backend === 'cuda')
    expect(replicas).toHaveLength(2)
    expect(replicas.every(lane => lane.calibrated && lane.completed >= 16)).toBe(true)
    pool.setOcrActive(true)
    expect(pool.status().lanes.filter(lane => lane.backend === 'cuda').every(lane => !lane.qualified)).toBe(true)
  })

  it('reserves CPU capacity only during cold OCR startup and releases it for warm OCR', async () => {
    const { pool } = await poolFor('main,igpu,npu,cpu:3', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native', batchSize: 16 },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 16384,
    })
    const requests = Array.from({ length: 192 }, (_, i) => 'text-' + i)
    const cpus = () => pool.status().lanes.filter(lane => lane.device === 'CPU')
    pool.setOcrActive(true, 'cold')
    const first = await pool.embed(requests)
    expect(first.map(v => v[0])).toEqual(requests.map((_, i) => i + 1))
    expect(cpus().every(lane => lane.blockedReason === 'CPU query only during OCR startup')).toBe(true)
    expect(pool.status().lanes.find(lane => lane.device === 'GPU.0')?.blockedReason).toBeUndefined()
    expect(cpus().filter(lane => lane.completed > 0)).toHaveLength(0)
    expect(pool.status().lanes.find(l => l.device === 'NPU')?.completed).toBe(192)
    const overflow = await pool.embed(['text-2__long__', 'text-3__long__', 'text-4__long__'])
    expect(overflow.map(v => v[0])).toEqual([3, 4, 5])
    expect(pool.status().lanes.find(l => l.device === 'GPU.0')?.completed).toBe(3)
    pool.setOcrActive(true, 'resident')
    expect(cpus().every(lane => !lane.blockedReason)).toBe(true)
    await pool.embed(requests)
    expect(cpus().filter(lane => lane.completed > 0)).toHaveLength(3)
  })

  it('shows the cold iGPU reservation only while short inputs wait for the NPU', async () => {
    const { pool } = await poolFor('main,igpu,npu,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      env: { FAKE_EMBED_HOLD_DEVICE: 'npu' }, timeoutMs: 10_000,
    })
    const igpu = () => pool.status().lanes.find(lane => lane.device === 'GPU.0')
    pool.setOcrActive(true)
    // The short NPU claims the shortest input first.
    const pending = pool.embed(['__hold__', 'text-2 waiting', 'text-3 waiting'])
    try {
      await vi.waitFor(() => expect(igpu()?.blockedReason).toContain('NPU drains short inputs'), { timeout: 5000 })
    } finally { await pending }
    expect(igpu()?.blockedReason).toBeUndefined()
  }, 15_000)

  it('restores all CPU workers after the cold-start window even if a long scan is still active', async () => {
    const { pool } = await poolFor('main,igpu,npu,cpu:3', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
    })
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000)
    try {
      pool.setOcrActive(true)
      now.mockReturnValue(95_000)
      pool.setOcrActive(true)
      now.mockReturnValue(101_000)
      await pool.embed(Array.from({ length: 96 }, (_, i) => 'text-' + i))
      const status = pool.status()
      expect(status.ocrActive).toBe(true)
      expect(status.mainGpuAllowed).toBe(false)
      expect(status.lanes.filter(lane => lane.device === 'CPU').every(lane => !lane.blockedReason)).toBe(true)
      expect(status.lanes.filter(lane => lane.device === 'CPU' && lane.completed > 0)).toHaveLength(3)
    } finally {
      now.mockRestore()
    }
  })

  it('drains a CUDA batch before warm OCR and resumes the same worker', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_GPU_MODE', 'alternate')
    try {
      const { pool, log, pids } = await poolFor('main', {
        cuda: { python: process.execPath, workerPath, modelDir: '/models/native', batchSize: 32 },
        mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 7000,
        env: { FAKE_EMBED_HOLD_DEVICE: 'main' },
      })
      pool.setOcrActive(false, 'resident')
      const pending = pool.embed(['text-1__hold__'])
      await vi.waitFor(() => expect(recordedTexts(log)).toHaveLength(1), { timeout: 2500 })
      const before = readFileSync(pids, 'utf8')
      const drain = pool.setOcrActive(true, 'resident')
      expect(drain).toBeInstanceOf(Promise)
      expect(pool.status().mainGpuAllowed).toBe(false)
      await drain
      expect(pool.status().lanes[0]).toMatchObject({ qualified: true, completed: 1 })
      await pending
      const next = pool.embed(Array.from({ length: 32 }, (_, i) => 'text-' + (i + 2)))
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(recordedTexts(log)).toHaveLength(1)
      pool.setOcrActive(false, 'resident')
      await next
      expect(readFileSync(pids, 'utf8')).toBe(before)
      expect(recordedTexts(log)[1]?.texts).toHaveLength(32)
      pool.setOcrActive(true, 'cold')
      expect(pool.status().lanes[0]?.qualified).toBe(false)
    } finally { vi.unstubAllEnvs() }
  }, 10_000)

  it('bounds CUDA batches beside a warm OCR engine and preempts for cold starts', async () => {
    const { pool, log } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native', batchSize: 32 },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 4731,
    })
    pool.setOcrActive(true, 'resident')
    await pool.embed(Array.from({ length: 48 }, (_, i) => 'text-' + i))
    const work = recordedTexts(log).filter(row => row.device === 'main')
    expect(work.length).toBeGreaterThan(0)
    expect(work.every(row => row.texts.length <= 8)).toBe(true)
    expect(pool.status()).toMatchObject({ ocrActive: true, mainGpuAllowed: true })
    pool.setOcrActive(false, 'resident')
    await pool.embed(Array.from({ length: 48 }, (_, i) => 'text-' + (i + 48)))
    const idle = recordedTexts(log).filter(row => row.device === 'main').slice(work.length)
    expect(idle.length).toBeGreaterThan(0)
    expect(idle.every(row => row.texts.length <= 8)).toBe(true)
    expect(pool.status()).toMatchObject({ ocrActive: false, mainGpuAllowed: true })
    pool.setOcrActive(true, 'cold')
    expect(pool.status()).toMatchObject({ ocrActive: true, mainGpuAllowed: false })
    expect(pool.status().lanes[0]?.qualified).toBe(false)
  })

  it.each([[0, 1], [2048, 2]])('parks unprobed or replicated CUDA through OCR idle time (%i MiB, %i workers)', async (reserve, workers) => {
    const { pool } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native', workers },
      mainGpuMinFreeMiB: reserve, freeMainGpuMemory: async () => 15000,
    })
    pool.setOcrActive(false, 'resident')
    expect(pool.status()).toMatchObject({ ocrActive: false, mainGpuAllowed: false })
    pool.setOcrActive(false, 'cold')
    expect(pool.status().mainGpuAllowed).toBe(true)
  })

  it('defers an OpenVINO fallback until the idle OCR engine unloads', async () => {
    const { pool, log } = await poolFor('main,cpu:1', {
      cuda: { python: join(tmpdir(), 'missing-cuda-python'), workerPath, modelDir: '/models/native' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 12000,
    })
    pool.setOcrActive(false, 'resident')
    await pool.embed(['text-1', 'text-2'])
    expect(batches(log).some(row => row.device === 'main')).toBe(false)
    expect(pool.status().lanes[0]).toMatchObject({ backend: 'openvino', qualified: false })
    pool.setOcrActive(false)
    for (let i = 0; i < 30 && !pool.status().lanes[0]?.calibrated; i++) {
      await pool.embed(['text-3', 'text-4'])
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(pool.status().lanes[0]).toMatchObject({ qualified: true, calibrated: true })
  })

  it('honors the reserve even if only a reduced batch would be launched', async () => {
    const { pool, log } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 4590,
    })
    pool.setOcrActive(true, 'resident')
    await pool.embed(['text-1', 'text-2'])
    expect(batches(log).some(row => row.device === 'main')).toBe(false)
    expect(pool.status().lanes[0]?.blockedReason).toContain('4608')
  })

  it('keeps OCR warm between scans and retries a blocked CUDA backlog after idle release', async () => {
    let free = 4568
    const release = vi.fn(async (needed: () => boolean) => {
      if (!needed()) return false
      pool.setOcrActive(false, 'unknown')
      free = 8192
      pool.setOcrActive(false, 'cold')
      return true
    })
    const { pool } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => free, releaseIdleOcr: release,
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      pool.setOcrActive(false, 'resident')
      await pool.embed(['text-1'])
      expect(pool.status().lanes[0]?.blockedReason).toContain('4608')
      expect(release).not.toHaveBeenCalled()
      clock.mockReturnValue(100 + MAIN_GPU_MEMORY_CACHE_MS)
      await pool.embed(['text-2'], 'query')
      expect(release).not.toHaveBeenCalled()
      await pool.embed(Array.from({ length: 64 }, (_, i) => 'text-' + i))
      await vi.waitFor(() => expect(pool.status().lanes[0]?.calibrated).toBe(true))
      expect(release).toHaveBeenCalledTimes(1)
      await pool.embed(['text-3'])
      expect(pool.status().lanes[0]).toMatchObject({ backend: 'cuda', freeMiB: 8192 })
      expect(pool.status().lanes[0]!.completed).toBeGreaterThan(0)
    } finally { clock.mockRestore() }
  })

  it.each(['active', 'unknown', 'paused', 'failed probe', 'enough memory', 'retained'])(
    'preserves OCR during CUDA admission when %s', async state => {
      const release = vi.fn(async () => false)
      const { pool } = await poolFor('main,cpu:1', {
        cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
        mainGpuMinFreeMiB: 2048, releaseIdleOcr: release,
        freeMainGpuMemory: async () => {
          if (state === 'failed probe') throw new Error('no response')
          return state === 'enough memory' ? 8192 : 4568
        },
      })
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
      try {
        pool.setOcrActive(state === 'active', state === 'unknown' ? 'unknown' : 'resident')
        if (state === 'paused') pool.pauseMainGpu()
        clock.mockReturnValue(100 + MAIN_GPU_MEMORY_CACHE_MS)
        const work = Array.from({ length: 32 }, (_, i) => 'text-' + i)
        await pool.embed(work)
        await pool.embed(work)
        expect(release).toHaveBeenCalledTimes(state === 'retained' ? 1 : 0)
      } finally { clock.mockRestore() }
    })

  it('holds GPU-only work through OCR idle grace and still enforces the reserve after release', async () => {
    let free = 4568
    const release = vi.fn(async () => {
      free = 2047
      pool.setOcrActive(false, 'cold')
      return true
    })
    const { pool, log } = await poolFor('main', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => free, releaseIdleOcr: release,
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      pool.setOcrActive(false, 'resident')
      clock.mockReturnValue(100 + MAIN_GPU_MEMORY_CACHE_MS - 200)
      await expect(pool.embed(['text-0'], 'query')).rejects.toThrow('4608')
      const rejected = expect(pool.embed(['text-1'])).rejects.toThrow('2047 MiB free')
      pool.setSearchActive(true)
      try { await expect(pool.embed(['text-2'], 'query')).rejects.toThrow('4608') }
      finally { pool.setSearchActive(false) }
      expect(release).not.toHaveBeenCalled()
      clock.mockReturnValue(100 + MAIN_GPU_MEMORY_CACHE_MS)
      await rejected
      expect(release).toHaveBeenCalledTimes(1)
      expect(recordedTexts(log)).toHaveLength(0)
    } finally { clock.mockRestore() }
  })

  it('does not load another CUDA worker when only one fits', async () => {
    const { pool } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native', workers: 2 },
      mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => 6100,
    })
    await pool.embed(['text-1', 'text-2'])
    expect(pool.status().lanes[0]?.completed).toBe(2)
    expect(pool.status().lanes[1]?.qualified).toBe(false)
    expect(pool.status().lanes[1]?.blockedReason).toContain('reserve')
  })

  it('uses the next CPU for CUDA calibration after the first fails during a cold query', async () => {
    const { pool } = await poolFor('main,cpu:2', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      env: { FAKE_EMBED_FAIL_FIRST_CPU: '1' },
      freeMainGpuMemory: async () => 16000,
    })
    pool.setSearchActive(true)
    try {
      await pool.embed(['text-1'], 'query')
      const { lanes } = pool.status()
      expect(lanes.find(lane => lane.device === 'GPU.1')).toMatchObject({ enabled: true, calibrated: true, backend: 'cuda' })
      expect(lanes.filter(lane => lane.device === 'CPU').map(lane => lane.enabled)).toEqual([false, true])
    } finally { pool.setSearchActive(false) }
    await pool.embed(['text-2', 'text-3'])
    expect(pool.status().lanes.find(lane => lane.device === 'GPU.1')?.completed).toBeGreaterThan(0)
  })

  it('calibrates a CUDA-only layout with a disposable reference worker', async () => {
    const { pool } = await poolFor('main', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      freeMainGpuMemory: async () => 16000,
    })
    expect(await pool.embed(['text-1', 'text-2'])).toHaveLength(2)
    expect(pool.status().lanes).toMatchObject([{ backend: 'cuda', calibrated: true, completed: 2 }])
    expect(pool.hasMainGpu).toBe(true)
    const cpu = (await poolFor('cpu:1')).pool
    expect(cpu.status().mainGpuAllowed).toBe(false)
    expect(cpu.hasMainGpu).toBe(false)
  })

  it('rejects bulk work when the only lane is memory blocked and retries after a fresh admission', async () => {
    let free = 64
    const { pool } = await poolFor('main', { mainGpuMinFreeMiB: 2048, freeMainGpuMemory: async () => free })
    await expect(pool.embed(['text-1', 'text-2'])).rejects.toThrow('reserve')
    free = 6144
    pool.setOcrActive(true)
    pool.setOcrActive(false)
    expect(await pool.embed(['text-1', 'text-2'])).toHaveLength(2)
  })

  it('never serves alternate weights without a qualified reference', async () => {
    const { pool, log } = await poolFor('main,cpu:1', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      env: { FAKE_EMBED_DISABLE_DEVICE: 'cpu' },
    })
    await expect(pool.embed(['text-1'])).rejects.toThrow('CPU reference')
    expect(recordedTexts(log)).toHaveLength(0)
  })

  it('falls back from a missing CUDA runtime to OpenVINO with calibration', async () => {
    const { pool } = await poolFor('main,cpu:1', {
      cuda: { python: join(tmpdir(), 'missing-cuda-python'), workerPath, modelDir: '/models/native' },
    })
    await pool.embed(['text-1', 'text-2'])
    expect(pool.status().lanes[0]).toMatchObject({ backend: 'openvino', calibrated: true, completed: 2 })
  })

  it.skipIf(process.platform === 'win32')('verifies the reserve before falling back from a missing CUDA interpreter', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'dsh-probe-'))
    roots.push(bin)
    const id = 'GPU-00000000-0000-0000-0000-000000000001'
    const python = join(bin, 'ov-python')
    await writeFile(python, `#!/bin/sh
if [ "$1" = "-I" ]; then echo ${id}; exit 0; fi
exec "$TEST_NODE" "$@"
`, { mode: 0o700 })
    await writeFile(join(bin, 'nvidia-smi'), `#!/bin/sh
[ "$1" = "--id=${id}" ] || exit 1
echo "${id}, 8192"
`, { mode: 0o700 })
    const { pool } = await poolFor('main', {
      python, mainGpuMinFreeMiB: 2048,
      env: { DSH_KNOWLEDGE_NVIDIA_SMI_PATH: join(bin, 'nvidia-smi'), TEST_NODE: process.execPath, CUDA_VISIBLE_DEVICES: '0' },
      cuda: { python: join(bin, 'missing-cuda'), workerPath, modelDir: '/models/native' },
    })
    await expect(pool.embed(['text-1'])).resolves.toHaveLength(1)
    expect(pool.status().lanes[0]).toMatchObject({ backend: 'openvino', calibrated: true, completed: 1 })
  })

  it('calibrates a matching accelerator lane against the CPU reference', async () => {
    const { pool } = await poolFor('igpu,cpu:1')
    await pool.embed(['text-1'])
    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(true)
    expect(igpu?.calibrated).toBe(true)
    expect(igpu?.cosine ?? 0).toBeGreaterThan(0.99)
    expect(igpu?.texts).toBe(1)
    expect(igpu?.textsPerSecond ?? 0).toBeGreaterThan(0)
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.calibrated).toBe(true)
    expect(cpu?.cosine).toBeUndefined()
  })

  it('disables an accelerator lane whose calibration vectors diverge', async () => {
    const warnings: string[] = []
    const { pool } = await poolFor('igpu,cpu:1', { env: { FAKE_EMBED_DIVERGE_DEVICE: 'igpu' }, warnings })
    const [vector] = await pool.embed(['text-7'])
    expect(vector?.[0]).toBe(8)

    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(false)
    expect(igpu?.qualified).toBe(false)
    expect(igpu?.calibrated).toBe(false)
    expect(igpu?.cosine ?? 1).toBeLessThan(0.99)
    expect(igpu?.lastError).toContain('calibration cosine')
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.enabled).toBe(true)
    expect(cpu?.completed).toBe(1)
    expect(warnings.some(message => message.includes('GPU.0') && message.includes('cosine'))).toBe(true)
  })

  it('skips calibration when there is no CPU reference lane', async () => {
    const { pool } = await poolFor('igpu')
    await pool.embed(['text-2'])
    const igpu = pool.status().lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(true)
    expect(igpu?.calibrated).toBe(false)
    expect(igpu?.cosine).toBeUndefined()
  })

  it('blocks the main lane below the free-memory reserve and caches the probe', async () => {
    let calls = 0
    const warnings: string[] = []
    const { pool } = await poolFor('main,cpu:1', {
      mainGpuMinFreeMiB: 2048,
      freeMainGpuMemory: async () => { calls += 1; return 1024 },
      warnings,
    })
    await pool.embed(['text-1'])
    await pool.embed(['text-2'])

    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.enabled).toBe(true)
    expect(main?.completed).toBe(0)
    expect(main?.freeMiB).toBe(1024)
    expect(main?.blockedReason).toContain('1024')
    expect(main?.blockedReason).toContain('2048')
    expect(calls).toBe(1)
    expect(warnings.filter(message => message.includes('GPU.1')).length).toBe(1)
  })

  it('admits the main lane above the free-memory reserve', async () => {
    let calls = 0
    const { pool } = await poolFor('main', {
      mainGpuMinFreeMiB: 2048,
      freeMainGpuMemory: async () => { calls += 1; return 4096 },
    })
    const [vector] = await pool.embed(['text-4'])
    expect(vector?.[0]).toBe(5)
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.completed).toBe(1)
    expect(main?.freeMiB).toBe(4096)
    expect(main?.blockedReason).toBeUndefined()
    expect(calls).toBe(2) // before allocation and after warmup
  })

  it('holds a fast OpenVINO lane when model allocation consumes the remaining reserve', async () => {
    let probes = 0
    const { pool, log } = await poolFor('main', {
      mainGpuMinFreeMiB: 2048,
      freeMainGpuMemory: async () => ++probes === 1 ? 2500 : 1200,
    })
    await expect(pool.embed(['text-8'])).rejects.toThrow('reserve')
    expect(probes).toBe(2)
    expect(recordedTexts(log)).toHaveLength(0)
  })

  it('blocks rather than throws when the free-memory probe fails', async () => {
    const warnings: string[] = []
    const { pool } = await poolFor('main,cpu:1', {
      mainGpuMinFreeMiB: 2048,
      freeMainGpuMemory: async () => { throw new Error('nvidia-smi missing') },
      warnings,
    })
    const [vector] = await pool.embed(['text-3'])
    expect(vector?.[0]).toBe(4)
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.blockedReason).toContain('nvidia-smi missing')
    expect(main?.freeMiB).toBeUndefined()
    expect(warnings.some(message => message.includes('GPU.1'))).toBe(true)
  })

  it('drops in-flight CPU work when an interactive request preempts the pool', async () => {
    const { pool } = await poolFor('cpu:1', {
      env: { FAKE_EMBED_HOLD_DEVICE: 'cpu' },
      timeoutMs: 10_000,
    })
    const pending = pool.embed(['__hold__ 1', '2', '3', '4', '5', '6', '7', '8'])
    await new Promise(resolve => setTimeout(resolve, 300))
    pool.preemptForInteractive()
    expect(pool.status().interactivePaused).toBe(true)
    expect(pool.status().lanes[0]?.blockedReason).toMatch(/query only/)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(settled).toBe(false)
    pool.resumeAfterInteractive()
    const vectors = await pending
    expect(vectors.map(vector => vector[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
    expect(pool.status().interactivePaused).toBe(false)
  })

  it('keeps serving query embeddings while an interactive pause holds bulk work', async () => {
    const { pool } = await poolFor('cpu:1', { timeoutMs: 10_000 })
    pool.preemptForInteractive()
    expect(pool.status().interactivePaused).toBe(true)
    const vectors = await pool.embed(['7'], 'query')
    expect(vectors[0]?.[0]).toBe(8)
    expect(pool.status().interactivePaused).toBe(true)
    let bulkSettled = false
    const bulk = pool.embed(['1', '2', '3', '4', '5', '6', '7', '8'])
    void bulk.then(() => { bulkSettled = true }, () => { bulkSettled = true })
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(bulkSettled).toBe(false)
    pool.resumeAfterInteractive()
    const bulked = await bulk
    expect(bulked.map(vector => vector[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('parks the main GPU lane while OCR runs', async () => {
    const { pool } = await poolFor('main', {
      env: { FAKE_EMBED_HOLD_DEVICE: 'main' },
      mainGpuMinFreeMiB: 0,
      timeoutMs: 10_000,
    })
    const pending = pool.embed(['__hold__ 1', '2', '3', '4', '5', '6', '7', '8'])
    await new Promise(resolve => setTimeout(resolve, 300))
    pool.setOcrActive(true)
    expect(pool.status().ocrActive).toBe(true)
    expect(pool.status().mainGpuAllowed).toBe(false)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(settled).toBe(false)
    pool.setOcrActive(false)
    const vectors = await pending
    expect(vectors.map(vector => vector[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
    expect(pool.status().ocrActive).toBe(false)
  })

  it('preempts only for providers that run on this machine', () => {
    expect(shouldPreemptForProvider('ollama')).toBe(true)
    expect(shouldPreemptForProvider(' Local ')).toBe(true)
    expect(shouldPreemptForProvider('llama.cpp')).toBe(true)
    expect(shouldPreemptForProvider('vllm')).toBe(true)
    expect(shouldPreemptForProvider('lmstudio')).toBe(true)
    expect(shouldPreemptForProvider('deepseek-official')).toBe(false)
    expect(shouldPreemptForProvider('openai')).toBe(false)
    expect(shouldPreemptForProvider(undefined)).toBe(false)
  })

  it('keeps a manual main-GPU pause after interactive work resumes', async () => {
    const { pool } = await poolFor('main,igpu,cpu:1')
    pool.pauseMainGpu()
    expect(pool.status().mainGpuAllowed).toBe(false)
    pool.preemptForInteractive()
    pool.resumeAfterInteractive()
    expect(pool.status().mainGpuAllowed).toBe(false)
    pool.setMainGpuAllowed(true)
    expect(pool.status().mainGpuAllowed).toBe(true)
  })

  it.each(['operator', 'interactive', 'ocr'])('releases cold queries during a %s hold while preserving bulk startup', async hold => {
    const { pool, log } = await poolFor('main', {
      cuda: { python: process.execPath, workerPath, modelDir: '/models/native' },
      env: { FAKE_EMBED_HOLD_DEVICE: 'cpu' }, freeMainGpuMemory: async () => 16000,
    })
    const embed = IgpuEmbedder.prototype.embed
    let stall = true
    const spy = vi.spyOn(IgpuEmbedder.prototype, 'embed').mockImplementation(function (this: IgpuEmbedder, texts, signal) {
      if (stall && this.status().device === 'cpu') {
        stall = false
        return embed.call(this, ['__hold__ calibration'], signal)
      }
      return embed.call(this, texts, signal)
    })
    const park = (active: boolean) => {
      if (hold === 'operator') pool.setMainGpuAllowed(!active)
      else if (hold === 'ocr') pool.setOcrActive(active)
      else if (active) pool.preemptForInteractive()
      else pool.resumeAfterInteractive()
    }
    try {
      const bulk = pool.embed(['text-6'])
      const results = [1, 2].map(n => pool.embed(['cold-' + n], 'query').catch(error => error))
      await vi.waitFor(() => expect(batches(log).some(item => item.texts.includes('__hold__ calibration'))).toBe(true))
      park(true)
      const rejected = await Promise.race([Promise.all(results), new Promise(resolve => setTimeout(resolve, 700))])
      expect(rejected).toMatchObject([{ code: 'main_gpu_parked' }, { code: 'main_gpu_parked' }])
      expect(recordedTexts(log)).toEqual([])
      park(false)
      await expect(bulk).resolves.toHaveLength(1)
      await expect(pool.embed(['resumed'], 'query')).resolves.toHaveLength(1)
    } finally { spy.mockRestore() }
  })

  it('settles cold and in-flight queries on a main-only interactive hold and resumes bulk', async () => {
    const { pool, log } = await poolFor('main', {
      env: { FAKE_EMBED_HOLD_DEVICE: 'main' }, mainGpuMinFreeMiB: 0, timeoutMs: 10_000,
    })
    pool.preemptForInteractive()
    await expect(pool.embed(['cold'], 'query')).rejects.toMatchObject({ code: 'main_gpu_parked' })
    pool.resumeAfterInteractive()
    const query = pool.embed(['__hold__ query'], 'query')
    const failed = expect(query).rejects.toThrow(/parked/)
    await vi.waitFor(() => expect(batches(log).some(item => item.texts.includes('__hold__ query'))).toBe(true))
    pool.preemptForInteractive()
    await failed
    const bulk = pool.embed(['text-6'])
    await expect(pool.embed(['warm'], 'query')).rejects.toThrow(/parked/)
    pool.resumeAfterInteractive()
    expect((await bulk)[0]?.[0]).toBe(7)
    await expect(pool.embed(['resumed'], 'query')).resolves.toHaveLength(1)
  })

  it('serves a query from a parked CPU lane instead of bulk work', async () => {
    const { pool, log } = await poolFor('npu,cpu:1', {
      env: { FAKE_EMBED_HOLD_DEVICE: 'npu' },
      timeoutMs: 10_000,
    })
    const bulk = pool.embed(Array.from({ length: 64 }, (_, i) => '__hold__ ' + i))
    void bulk.catch(() => {})
    await vi.waitFor(() => expect(batches(log).some(batch => batch.device === 'npu' && batch.texts.some(text => text.includes('__hold__')))).toBe(true), { timeout: 10_000 })
    pool.setSearchActive(true)
    const query = pool.embed(['query text'], 'query')
    try {
      await query
      expect(batches(log).some(batch => batch.device === 'cpu' && batch.texts.includes('query text'))).toBe(true)
    } finally { pool.setSearchActive(false) }
    await bulk
    expect(await query).toHaveLength(1)
  }, 15_000)

  it('parks CPU lanes for a search rerank', async () => {
    const { pool } = await poolFor('cpu:1', { env: { FAKE_EMBED_HOLD_DEVICE: 'cpu' }, timeoutMs: 10_000 })
    const pending = pool.embed(['__hold__ 1', '2', '3', '4', '5', '6', '7', '8'])
    await new Promise(resolve => setTimeout(resolve, 300))
    pool.setSearchActive(true)
    expect(pool.status().searchActive).toBe(true)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(settled).toBe(false)
    pool.setSearchActive(false)
    const vectors = await pending
    expect(vectors.map(vector => vector[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
    expect(pool.status().searchActive).toBe(false)
  }, 10_000)

  it('skips the memory probe when the reserve is zero', async () => {
    let calls = 0
    const { pool } = await poolFor('main', {
      mainGpuMinFreeMiB: 0,
      freeMainGpuMemory: async () => { calls += 1; return 0 },
    })
    const [vector] = await pool.embed(['text-6'])
    expect(vector?.[0]).toBe(7)
    expect(calls).toBe(0)
    const main = pool.status().lanes.find(lane => lane.device === 'GPU.1')
    expect(main?.freeMiB).toBeUndefined()
    expect(main?.blockedReason).toBeUndefined()
  })
})
