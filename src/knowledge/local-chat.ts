import { randomBytes } from 'node:crypto'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Agent, fetch as directFetch } from 'undici'
import { downloadPinnedAsset, verifyPinnedAsset } from './ocr3-download.js'
import { dshHome } from './ocr3-release.js'
import { Capacity, untilAbort } from './shared-work.js'
import type { SetupStep } from './index.js'

export const LOCAL_CHAT_ID = 'lfm3-1.7b'
export const LOCAL_CHAT_PROVIDER = 'knowledge-local'
const weights = {
  name: 'LFM3-1.7B-BF16.gguf', bytes: 3466626336,
  sha256: '39158a79f56edb85e0c4252ce6447b8d7883ef82ffedd02f0cda7c84da5e9f68',
  origin: 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/',
}
const build = 'b13171'
const runners: Record<string, [string, number, string]> = {
  'linux-x64': ['ubuntu-x64.tar.gz', 23947989, '9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b'],
  'linux-arm64': ['ubuntu-arm64.tar.gz', 19460825, '3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d'],
  'darwin-arm64': ['macos-arm64.tar.gz', 17281988, '2aabc6be47f7287c30c734c6af2118a765b8e1db17bde84af3a34c134561d84b'],
  'darwin-x64': ['macos-x64.tar.gz', 12864698, 'bae9cd399cb4d676a85c736edbc7c0ef4e186a5be615efd0b8d17bdaaff04b86'],
  'win32-x64': ['win-cpu-x64.zip', 25741203, '5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef'],
}

async function freePort(): Promise<number> {
  const server = createServer()
  return new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => address && typeof address !== 'string' ? accept(address.port) : reject(new Error('Cannot allocate local chat port')))
    })
  })
}

interface Runner {
  child: ChildProcess
  closed: Promise<void>
  url: string
  headers: Record<string, string>
  client: Agent
}

/** One private inference process per profile. Model selection never changes the embedding configuration. */
export class LocalChat {
  private readonly root = join(dshHome(), 'storages', 'knowledge-chat')
  private readonly queue = new Capacity(1, 3)
  private readonly model = resolve(process.env.DSH_KNOWLEDGE_LFM_MODEL || join(this.root, weights.name))
  private readonly external = process.env.DSH_KNOWLEDGE_LLAMA_SERVER ||
    (process.platform === 'linux' && existsSync('/usr/local/lib/ollama/llama-server') ? '/usr/local/lib/ollama/llama-server' : undefined)
  private readonly platform = runners[process.platform + '-' + process.arch]
  private installation?: Promise<void>
  private runner?: Runner
  private idle?: NodeJS.Timeout
  private epoch = new AbortController()
  private operation?: Promise<void>
  private state: SetupStep = { id: 'chat', label: 'LFM3 1.7B', state: 'pending', progress: 0, detail: '' }

  constructor(private readonly admission: () => AbortSignal) {}
  get status(): SetupStep { return this.state }

  prepare(): Promise<void> {
    const signal = AbortSignal.any([this.admission(), this.epoch.signal])
    signal.throwIfAborted()
    if (this.installation) return this.installation
    if (this.state.state === 'ready') return Promise.resolve()
    this.state = { ...this.state, state: 'downloading', detail: '', progress: 0 }
    const work = this.install(signal).then(() => {
      signal.throwIfAborted()
      this.state = { ...this.state, state: 'ready', progress: 100 }
    }).catch(error => {
      this.state = { ...this.state, state: signal.aborted ? 'pending' : 'error', detail: 'Local chat setup did not finish. Check disk space, model files and the runtime.' }
      throw error
    }).finally(() => { this.installation = undefined })
    this.installation = work
    return work
  }

  private async install(signal: AbortSignal): Promise<void> {
    if (!this.external && !this.platform) throw new Error('Set DSH_KNOWLEDGE_LLAMA_SERVER on this platform')
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (this.external) await access(this.external)
    else {
      const [suffix, bytes, sha256] = this.platform!
      const name = `llama-${build}-bin-${suffix}`
      await downloadPinnedAsset(`https://github.com/ggml-org/llama.cpp/releases/download/${build}/${name}`,
        join(this.root, name), { bytes, sha256 }, () => {}, signal)
    }
    if (process.env.DSH_KNOWLEDGE_LFM_MODEL) {
      if (!await verifyPinnedAsset(this.model, weights, signal)) throw new Error('LFM3 BF16 file does not match the expected model')
    } else {
      await downloadPinnedAsset(weights.origin + weights.name, this.model, weights, bytes => {
        this.state = { ...this.state, progress: Math.min(99, Math.floor(100 * bytes / weights.bytes)) }
      }, signal)
    }
  }

  private async launch(signal: AbortSignal, cpu: boolean): Promise<Runner> {
    const dir = await mkdtemp(join(this.root, 'run-'))
    let live: Runner | undefined
    try {
      let binary = this.external
      if (!binary) {
        const [suffix, bytes, sha256] = this.platform!
        const archive = join(this.root, `llama-${build}-bin-${suffix}`)
        if (!await verifyPinnedAsset(archive, { bytes, sha256 }, signal)) throw new Error('Local chat runtime checksum changed')
        await promisify(execFile)('tar', ['-xf', archive, '-C', dir], { signal, timeout: 60_000 })
        binary = process.platform === 'win32' ? join(dir, 'llama-server.exe') : join(dir, 'llama-' + build, 'llama-server')
      }
      const port = await freePort()
      const key = randomBytes(32).toString('hex')
      const keyFile = join(dir, 'key')
      await writeFile(keyFile, key, { mode: 0o600 })
      const env = { ...process.env }
      const lib = dirname(binary)
      const cuda = join(lib, 'cuda_v13')
      if (!cpu && existsSync(join(cuda, 'libggml-cuda.so'))) {
        env.GGML_BACKEND_PATH = join(cuda, 'libggml-cuda.so')
        env.LD_LIBRARY_PATH = [lib, cuda, env.LD_LIBRARY_PATH].filter(Boolean).join(':')
      }
      signal.throwIfAborted()
      const child = spawn(binary, [
        '--host', '127.0.0.1', '--port', String(port), '--api-key-file', keyFile, '--no-webui', '--no-slots',
        '-m', this.model, '--alias', LOCAL_CHAT_ID, '-np', '1', '-t', '8', '-c', '32768',
        '--jinja', '--reasoning', 'auto', '--reasoning-format', 'deepseek', '-ngl', cpu ? '0' : 'auto',
      ], { cwd: dir, env, windowsHide: true, stdio: 'ignore' })
      const client = new Agent({ connections: 1 })
      const closed = new Promise<void>(done => {
        child.once('error', () => {})
        child.once('close', () => { void client.destroy().catch(() => {}); done() })
      }).finally(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}))
      const url = 'http://127.0.0.1:' + port
      const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
      live = { child, client, closed, url, headers }
      const ready = AbortSignal.any([signal, AbortSignal.timeout(100_000)])
      while (child.pid && child.exitCode === null && child.signalCode === null) {
        const response = await directFetch(url + '/v1/models', { dispatcher: client, headers, signal: ready }).catch(() => undefined)
        const data = await response?.json().catch(() => undefined) as { data?: { id: string }[] } | undefined
        if (response?.ok && data?.data?.some(model => model.id === LOCAL_CHAT_ID)) {
          ready.throwIfAborted()
          return live
        }
        await delay(200, undefined, { signal: ready })
      }
      throw new Error('LFM3 runtime exited during startup')
    } catch (error) {
      if (live) await this.stop(live)
      else await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  private async stop(runner: Runner): Promise<void> {
    if (this.runner === runner) this.runner = undefined
    if (runner.child.exitCode === null && runner.child.signalCode === null) runner.child.kill()
    const force = setTimeout(() => runner.child.kill('SIGKILL'), 4000)
    try { await runner.closed } finally { clearTimeout(force) }
  }

  async request(payload: unknown, abort: AbortSignal | undefined, onData: (value: unknown) => void): Promise<void> {
    const signal = AbortSignal.any([this.admission(), this.epoch.signal, AbortSignal.timeout(300_000), ...(abort ? [abort] : [])])
    const release = await this.queue.acquire(1, signal)
    clearTimeout(this.idle)
    const execute = async () => {
      signal.throwIfAborted()
      await untilAbort(this.prepare(), signal)
      let runner = this.runner
      if (!runner || runner.child.exitCode !== null || runner.child.signalCode !== null) {
        const cpu = process.env.DSH_KNOWLEDGE_LFM_DEVICE === 'cpu'
        try { runner = await this.launch(signal, cpu) } catch (error) {
          if (cpu || signal.aborted) throw error
          runner = await this.launch(signal, true)
        }
        this.runner = runner
      }
      try {
        const response = await directFetch(runner.url + '/v1/chat/completions', {
          dispatcher: runner.client, method: 'POST', headers: runner.headers, body: JSON.stringify(payload), signal,
        })
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new Error('Local chat request failed (HTTP ' + response.status + ')')
        }
        const decoder = new TextDecoder()
        let pending = ''
        for await (const bytes of response.body) {
          pending += decoder.decode(bytes, { stream: true })
          const lines = pending.split('\n')
          pending = lines.pop()!
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (data === '[DONE]') return
            onData(JSON.parse(data))
          }
        }
        throw new Error('Incomplete local chat stream')
      } catch (error) {
        if (signal.aborted) await this.stop(runner)
        throw error
      }
    }
    this.operation = execute()
    try { return await this.operation } finally {
      this.operation = undefined
      release()
      this.idle = setTimeout(() => { if (this.runner) void this.stop(this.runner) }, 90_000)
      this.idle.unref()
    }
  }

  async drain(): Promise<void> {
    this.epoch.abort()
    await Promise.allSettled([this.installation, this.operation])
    clearTimeout(this.idle)
    if (this.runner) await this.stop(this.runner)
    this.epoch = new AbortController()
  }
}
