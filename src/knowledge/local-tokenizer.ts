/** Explicit Hugging Face downloads and offline, standalone tokenizer previews. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { getHfEndpoint, localModelCacheDir } from './embed.js'
import { resolveHuggingFaceEndpoint, validateHuggingFaceRepoId } from './hf-repo.js'
import { LOCAL_TOKENIZER_RUNTIME } from './local-model-runtime.js'
import {
  parseTokenizerManifest, requireTokenizerRuntime, tokenizerDigest, TOKENIZER_LIMITS, TOKENIZER_MARKER,
  TOKENIZER_MARKER_LIMIT, type TokenizerFile, type TokenizerManifest,
} from './local-tokenizer-cache.js'
import { httpFetch } from './net.js'
import { readResponseBytes } from './response-body.js'
import { ensureWellFormed } from './text-safety.js'

export interface LocalTokenizerStatus {
  status: 'ready' | 'not_downloaded' | 'downloading' | 'validating' | 'unhealthy' | 'error'
  health: 'healthy' | 'unchecked' | 'checking' | 'unhealthy'
  progress: number
  message: string
  lastCheckedAt?: number
  tokenizerDir?: string
  revision?: string
}

export interface LocalTokenizerPreview {
  count: number
  ids: number[]
  tokens: string[]
  truncated: boolean
}

interface Target { id: string; root: string; directory: string }
interface Operation {
  directory: string
  controller: AbortController
  kind: 'download' | 'self-test' | 'preview'
  status?: LocalTokenizerStatus
  done: Promise<unknown>
}

const operations = new Set<Operation>()
const removing = new Map<string, Promise<void>>()
const failures = new Map<string, { kind: 'download' | 'self-test'; message: string }>()
const verified = new Map<string, string>()
let stopping: Promise<void> | undefined

function targetFor(modelId: string): Target {
  const id = validateHuggingFaceRepoId(modelId)
  const root = localModelCacheDir()
  // A single directory per repo avoids owner/model nesting, reserved Windows
  // filenames and collisions in case-insensitive caches.
  const name = `${encodeURIComponent(id).slice(0, 48)}-${tokenizerDigest(id).slice(0, 16)}`
  return { id, root, directory: join(root, '.dsh-tokenizers', name) }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const detail = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500)
const absent = (): LocalTokenizerStatus => ({ status: 'not_downloaded', health: 'unchecked', progress: 0, message: '' })
const validating = (): LocalTokenizerStatus => ({ status: 'validating', health: 'checking', progress: 100, message: '' })

function checkCurrent(target: Target, signal: AbortSignal): void {
  signal.throwIfAborted()
  if (target.root !== localModelCacheDir()) throw new Error('Local tokenizer cache directory changed')
}

/** The configured cache root itself can be a user-selected junction. Never
 * follow links inside the managed subtree when writing, reading or deleting. */
async function checkDirectory(target: Target, create = false): Promise<void> {
  for (const path of [join(target.root, '.dsh-tokenizers'), target.directory]) {
    if (create) await mkdir(path, { recursive: true })
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid local tokenizer directory')
  }
}

async function readMarker(target: Target): Promise<TokenizerManifest | undefined> {
  try {
    await checkDirectory(target)
    const path = join(target.directory, TOKENIZER_MARKER)
    const info = await lstat(path)
    if (!info.isFile() || info.size > TOKENIZER_MARKER_LIMIT) throw new Error('Invalid local tokenizer metadata')
    return parseTokenizerManifest(await readFile(path, 'utf8'), target.id)
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}

async function snapshotFiles(target: Target, marker: TokenizerManifest) {
  const directory = join(target.directory, marker.snapshot)
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid local tokenizer snapshot')
  return Promise.all((['tokenizer.json', 'tokenizer_config.json'] as const).map(async name => {
    const path = join(directory, name)
    const info = await lstat(path, { bigint: true })
    const expected = marker.files[name]
    if (!info.isFile() || Number(info.size) !== expected.bytes) throw new Error(`Invalid local ${name} size`)
    return { path, name, expected, stamp: [info.ino, info.ctimeNs, info.mtimeNs, expected.sha256].join(':') }
  }))
}

/** Polling a model list should not repeatedly read multi-megabyte vocabularies.
 * Verify changed files with bounded memory; actual use always verifies bytes. */
async function verifySnapshot(target: Target, marker: TokenizerManifest): Promise<void> {
  const files = await snapshotFiles(target, marker)
  const stamp = [marker.snapshot, ...files.map(file => file.stamp)].join(':')
  if (verified.get(target.directory) === stamp) return
  for (const file of files) {
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(file.path)) digest.update(chunk)
    if (digest.digest('hex') !== file.expected.sha256) throw new Error(`Invalid local ${file.name} digest`)
  }
  verified.set(target.directory, stamp)
}

export async function inspectLocalTokenizer(id: string): Promise<LocalTokenizerStatus> {
  const target = targetFor(id)
  const live = activity(target)?.status
  if (live) return live
  const failure = failures.get(target.directory)
  const message = failure?.message ?? ''
  try {
    const marker = await readMarker(target)
    if (!marker) return message ? { status: 'error', health: 'unhealthy', progress: 0, message } : absent()
    // A failed refresh leaves the previous snapshot usable. A failed probe
    // concerns the current snapshot itself, even if its checksums still match.
    if (failure?.kind === 'self-test') return { status: 'unhealthy', health: 'unhealthy', progress: 100, message }
    requireTokenizerRuntime(marker)
    await verifySnapshot(target, marker)
    if (target.root !== localModelCacheDir()) return absent()
    return { status: 'ready', health: 'healthy', progress: 100, message, lastCheckedAt: marker.validatedAt, tokenizerDir: target.directory, revision: marker.revision }
  } catch (error) {
    return { status: 'unhealthy', health: 'unhealthy', progress: 100, message: detail(error) }
  }
}

async function runTokenizer(target: Target, marker: TokenizerManifest, signal: AbortSignal, text?: string): Promise<LocalTokenizerPreview> {
  const files = await snapshotFiles(target, marker)
  const [definition, config] = await Promise.all(files.map(async file => {
    const data = await readFile(file.path, { signal })
    if (tokenizerDigest(data) !== file.expected.sha256) throw new Error(`Invalid local ${file.name} digest`)
    // Give the worker a private, transferable buffer even for small pooled files.
    return Uint8Array.from(data)
  }))
  checkCurrent(target, signal)
  const worker = new Worker(new URL('./local-tokenizer-worker.mjs', import.meta.url), {
    execArgv: [], workerData: { definition, config, text }, transferList: [definition.buffer, config.buffer],
    resourceLimits: { maxOldGenerationSizeMb: 384 },
  })
  const budget = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  let abort: (() => void) | undefined
  try {
    const result = await new Promise<LocalTokenizerPreview>((resolve, reject) => {
      abort = () => reject(budget.reason)
      budget.addEventListener('abort', abort, { once: true })
      worker.once('error', reject)
      worker.once('messageerror', reject)
      worker.once('exit', () => reject(new Error('Tokenizer worker exited without a result')))
      worker.once('message', message => message?.ok ? resolve(message.result) : reject(new Error(message?.error ?? 'Tokenizer failed')))
    })
    checkCurrent(target, signal)
    return result
  } finally {
    if (abort) budget.removeEventListener('abort', abort)
    await worker.terminate()
  }
}

async function publish(target: Target, marker: TokenizerManifest, signal: AbortSignal): Promise<void> {
  const path = join(target.directory, TOKENIZER_MARKER)
  const temporary = `${path}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, JSON.stringify(marker) + '\n', { flag: 'wx', signal })
    checkCurrent(target, signal)
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function install(target: Target, operation: Operation, signal: AbortSignal): Promise<void> {
  const endpoint = resolveHuggingFaceEndpoint(getHfEndpoint())
  const previous = await readMarker(target).catch(() => undefined) // allow repair of damaged metadata
  checkCurrent(target, signal)
  await checkDirectory(target, true)
  const snapshot = randomUUID()
  const directory = join(target.directory, snapshot)

  async function download(name: TokenizerFile, revision?: string) {
    checkCurrent(target, signal)
    const url = `${endpoint}/${target.id}/resolve/${revision ?? 'main'}/${name}`
    const response = await httpFetch(url, { signal, timeoutMs: 90_000 })
    const commit = response.headers.get('x-repo-commit')
    if (response.status !== 200 || (revision && commit && commit !== revision)) {
      await response.body?.cancel().catch(() => {})
      throw new Error(response.status !== 200 ? `HTTP ${response.status} for ${name}` : 'Hugging Face repository revision changed')
    }
    const data = await readResponseBytes(response, TOKENIZER_LIMITS[name], signal, () => new Error(`${name} exceeds file size limit`))
    if (!data.byteLength) throw new Error(`Empty ${name}`)
    checkCurrent(target, signal)
    await writeFile(join(directory, name), data, { flag: 'wx', signal })
    return {
      revision: commit && /^[a-f\d]{40}$/i.test(commit) ? commit : undefined,
      file: { bytes: data.byteLength, sha256: tokenizerDigest(data) },
    }
  }

  await mkdir(directory)
  try {
    // Prefer a single commit for both files. Mirrors without a revision
    // header still support the regular /resolve/main/... convention.
    const config = await download('tokenizer_config.json')
    operation.status = { status: 'downloading', health: 'unchecked', progress: 10, message: '' }
    const definition = await download('tokenizer.json', config.revision)
    const marker: TokenizerManifest = {
      schemaVersion: 1, modelId: target.id, snapshot, revision: config.revision,
      runtime: LOCAL_TOKENIZER_RUNTIME, validatedAt: Date.now(),
      files: { 'tokenizer.json': definition.file, 'tokenizer_config.json': config.file },
    }
    operation.status = validating()
    await runTokenizer(target, marker, signal)
    marker.validatedAt = Date.now()
    await publish(target, marker, signal)
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  // Keep the previous installation intact up to the atomic marker rename.
  if (previous) await rm(join(target.directory, previous.snapshot), { recursive: true, force: true }).catch(() => {})
}

function activity(target: Target): Operation | undefined {
  return [...operations].find(op => op.directory === target.directory && op.kind !== 'preview')
}

function start<T>(
  target: Target, kind: Operation['kind'], action: (op: Operation, signal: AbortSignal) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  if (stopping || removing.has(target.directory)) throw new Error('Tokenizer is shutting down')
  if (operations.size >= 2 || activity(target)) throw new Error('Local tokenizer is busy, retry later')
  const controller = new AbortController()
  const budget = AbortSignal.any([controller.signal, AbortSignal.timeout(kind === 'download' ? 180_000 : 45_000), ...(signal ? [signal] : [])])
  const operation: Operation = {
    directory: target.directory, controller, kind, done: Promise.resolve(),
    status: kind === 'download' ? { status: 'downloading', health: 'unchecked', progress: 0, message: '' }
      : kind === 'self-test' ? validating() : undefined,
  }
  operations.add(operation)
  if (kind !== 'preview') failures.delete(target.directory)
  const done = Promise.resolve().then(() => {
    checkCurrent(target, budget)
    return action(operation, budget)
  }).catch(error => {
    if (kind !== 'preview' && !controller.signal.aborted && !signal?.aborted && target.root === localModelCacheDir()) {
      failures.set(target.directory, { kind, message: detail(error) })
    }
    throw error
  }).finally(() => operations.delete(operation))
  operation.done = done
  return done
}

/** Only this explicit operation contacts the Hub. Repeated clicks coalesce. */
export async function downloadLocalTokenizer(id: string): Promise<LocalTokenizerStatus> {
  const target = targetFor(id)
  const current = activity(target)?.status
  if (current) return current
  void start(target, 'download', (operation, signal) => install(target, operation, signal)).catch(() => {})
  return activity(target)!.status!
}

export async function selfTestLocalTokenizer(id: string, signal?: AbortSignal): Promise<LocalTokenizerStatus> {
  const target = targetFor(id)
  await start(target, 'self-test', async (_, budget) => {
    const marker = await readMarker(target)
    if (!marker) throw new Error('Tokenizer is not downloaded')
    await runTokenizer(target, marker, budget)
    if ((await readMarker(target))?.snapshot !== marker.snapshot) throw new Error('Local tokenizer changed during validation')
    await publish(target, { ...marker, runtime: LOCAL_TOKENIZER_RUNTIME, validatedAt: Date.now() }, budget)
  }, signal).catch(() => { signal?.throwIfAborted() })
  return inspectLocalTokenizer(id)
}

export async function tokenizeLocalText(id: string, text: string, signal?: AbortSignal): Promise<LocalTokenizerPreview> {
  if (typeof text !== 'string' || text.length > 8192) throw new Error('Tokenizer input must be a string of at most 8192 UTF-16 code units')
  const target = targetFor(id)
  return start(target, 'preview', async (_, budget) => {
    const failure = failures.get(target.directory)
    if (failure?.kind === 'self-test') throw new Error(failure.message)
    const marker = await readMarker(target)
    if (!marker) throw new Error('Tokenizer is not downloaded')
    requireTokenizerRuntime(marker)
    const result = await runTokenizer(target, marker, budget, ensureWellFormed(text))
    if ((await readMarker(target))?.snapshot !== marker.snapshot) throw new Error('Local tokenizer changed during preview')
    checkCurrent(target, budget)
    return result
  }, signal)
}

async function cancelWhere(matches: (op: Operation) => boolean): Promise<void> {
  const jobs = [...operations].filter(matches)
  for (const job of jobs) job.controller.abort()
  await Promise.allSettled(jobs.map(job => job.done))
}

export async function cancelLocalTokenizerDownload(id: string): Promise<LocalTokenizerStatus> {
  const target = targetFor(id)
  await cancelWhere(op => op.directory === target.directory && op.kind === 'download')
  return inspectLocalTokenizer(id)
}

export async function deleteLocalTokenizer(id: string): Promise<LocalTokenizerStatus> {
  const target = targetFor(id)
  if (stopping) throw new Error('Tokenizer is shutting down')
  if (!removing.has(target.directory)) {
    const done = cancelWhere(op => op.directory === target.directory).then(async () => {
      try {
        await checkDirectory(target)
        await rm(target.directory, { recursive: true, force: true })
      } catch (error) { if (!missing(error)) throw error }
      failures.delete(target.directory)
      verified.delete(target.directory)
    }).finally(() => removing.delete(target.directory))
    removing.set(target.directory, done)
  }
  await removing.get(target.directory)
  return absent()
}

export function hasActiveLocalTokenizerDownload(): boolean {
  return removing.size > 0 || [...operations].some(op => op.kind !== 'preview')
}

export function disposeLocalTokenizers(): Promise<void> {
  stopping ??= Promise.allSettled([cancelWhere(() => true), ...removing.values()]).then(() => {
    failures.clear()
    verified.clear()
    stopping = undefined
  })
  return stopping
}
