import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MultiLaneEmbedder, resolveEmbeddingCpuTopology, resolveEmbeddingLaneDescriptors, shouldPreemptForProvider } from '../src/knowledge/multilane-embed.js'

const workerPath = fileURLToPath(new URL('./fixtures/fake-embed-worker.mjs', import.meta.url))

const roots: string[] = []
const pools: MultiLaneEmbedder[] = []

async function poolFor(lanes: string, options: {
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
  warnings?: string[]
  npuAvailable?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-multilane-'))
  roots.push(root)
  const log = join(root, 'batches.log')
  const pids = join(root, 'pids.log')
  const pool = new MultiLaneEmbedder({
    python: options.python ?? process.execPath,
    modelDir: root,
    workerPath,
    lanes,
    cores: options.cores,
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
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'cpu:3' }).map(lane => lane.device))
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

  it('prefers the NPU for a single-text query and leaves the other lanes idle', async () => {
    const { pool, log } = await poolFor('igpu,npu,cpu:1')
    const [vector] = await pool.embed(['text-42'])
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
    pool.pauseMainGpu()
    await pool.embed(['text-1'])
    let status = pool.status()
    expect(status.mainGpuAllowed).toBe(false)
    expect(status.lanes.find(lane => lane.device === 'GPU.1')?.completed).toBe(0)
    expect(status.lanes.find(lane => lane.device === 'CPU')?.completed).toBe(1)

    pool.resumeMainGpu()
    status = pool.status()
    expect(status.mainGpuAllowed).toBe(true)
    await pool.embed(Array.from({ length: 16 }, (_, index) => `text-${index}`))
    expect(pool.status().lanes.find(lane => lane.device === 'GPU.1')?.completed).toBeGreaterThan(0)
  }, 15_000)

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
    expect(calls).toBe(1)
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
    const vectors = await pool.embed(['7'])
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
    const { pool } = await poolFor('igpu,cpu:1')
    pool.pauseMainGpu()
    expect(pool.status().mainGpuAllowed).toBe(false)
    pool.preemptForInteractive()
    pool.resumeAfterInteractive()
    expect(pool.status().mainGpuAllowed).toBe(false)
    pool.setMainGpuAllowed(true)
    expect(pool.status().mainGpuAllowed).toBe(true)
  })

  it('serves a query from a parked CPU lane instead of bulk work', async () => {
    const { pool } = await poolFor('npu,cpu:1', {
      env: { FAKE_EMBED_HOLD_DEVICE: 'npu' },
      timeoutMs: 10_000,
    })
    const bulk = pool.embed(['__hold__ 1', '2', '3', '4', '5', '6', '7', '8'])
    await new Promise(resolve => setTimeout(resolve, 250))
    pool.setSearchActive(true)
    const query = pool.embed(['query text'])
    const fast = await Promise.race([
      query.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1200)),
    ])
    expect(fast).toBe(true)
    pool.setSearchActive(false)
    await bulk
    expect(await query).toHaveLength(1)
  })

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
