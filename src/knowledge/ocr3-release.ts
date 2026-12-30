/**
 * Pinned OvisOCR3 release metadata, managed install paths and discovery.
 *
 * Security posture:
 * - `release.json` pins the worker wheel (bytes + SHA-256), the model manifest
 *   and the inference requirements at an immutable source commit, plus the
 *   model revision/weight. No URL is accepted from the browser: every download
 *   URL is derived from this file.
 * - A managed install is "ready" only when its `runtime.json` receipt matches
 *   the pin AND the interpreter/worker/weights it names still have the same
 *   size/mtime identity (a truncated or swapped file stops being discovered
 *   without hashing 1.7 GB on every status poll).
 * - The legacy install (`knowledge-markdown-v1/ocr/ocr3`) is discovered too,
 *   but it is never written or removed by the managed installer.
 * @module dsh-knowledge/knowledge/ocr3-release
 */

import { nativeState } from './native-scope.js'
import { accessSync, constants, existsSync, lstatSync, realpathSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One downloadable, content-pinned asset. */
export interface Ocr3PinnedAsset {
  bytes: number
  sha256: string
}

/** A pinned asset with an absolute https URL (manifest / requirements lock). */
export interface Ocr3PinnedUrlAsset extends Ocr3PinnedAsset {
  url: string
}

export interface Ocr3Pin {
  repository: string
  model: string
  revision: string
  weightBytes: number
  weightSha256: string
  release: {
    tag: string
    commit: string
    profile: string
    worker: Ocr3PinnedAsset & { name: string }
    manifest: Ocr3PinnedUrlAsset
    runtimeLock: Ocr3PinnedUrlAsset & { lockSha256: string }
    hardware: { compute: number; memoryMiB: number; driver: number }
  }
}

export interface Ocr3BootstrapPin {
  uv_version: string
  python_version: string
  platform: string
  url: string
  sha256: string
  bytes: number
}

/** Pinned dependency versions for the managed Python bootstrap (uv wheel). */
function readJsonAsset<T>(name: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../runtime/ocr3/${name}`, import.meta.url)), 'utf8')) as T
}

export const ocr3Pin: Ocr3Pin = readJsonAsset<Ocr3Pin>('release.json')
export const ocr3Bootstrap: Ocr3BootstrapPin = readJsonAsset<Ocr3BootstrapPin>('bootstrap.json')

/** A managed or legacy OvisOCR3 installation discovered on disk. */
export interface OcrInstall {
  python: string
  packageDir: string
  modelDir: string
  /** `managed` = this plugin's install root; `legacy` = knowledge-markdown-v1. */
  source: 'managed' | 'legacy'
  /** Present for managed installs: `releases/<worker sha256>/`. */
  releaseDir?: string
}

export type OcrInstallErrorStatus = 400 | 409 | 500

/** A caller-visible installer failure (mapped to JSON by the HTTP layer). */
export class OcrInstallError extends Error {
  readonly status: OcrInstallErrorStatus
  constructor(readonly code: string, message: string, status: OcrInstallErrorStatus = 409) {
    super(message)
    this.name = 'OcrInstallError'
    this.status = status
  }
}

/** `DSH_HOME` with the same `~/.dsh` fallback the rest of the plugin uses. */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** Default managed root: `<DSH_HOME>/storages/knowledge-ocr3/ocr3`. */
export function defaultOcr3Root(): string {
  return join(dshHome(), 'storages', 'knowledge-ocr3', 'ocr3')
}

/** The previous plugin's install path. Read-only for this plugin. */
export function legacyOcr3Root(): string {
  return join(dshHome(), 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
}

/** Remember the `ocrInstallDir` setting for discovery (empty = default). */
export function setConfiguredOcr3Root(value: string | undefined): void {
  const ownerState = nativeState(OcrInstallSettings)
  const trimmed = value?.trim()
  ownerState.configuredRoot = trimmed === undefined || trimmed === '' ? undefined : trimmed
  ownerState.rootGeneration += 1
}

/** Bumped whenever the configured root changes (discovery cache key). */
export function ocr3RootGeneration(): number {
  const ownerState = nativeState(OcrInstallSettings)
  return ownerState.rootGeneration
}

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (/^~[\\/]/.test(value)) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve the effective managed root without creating it. An empty/undefined
 * value uses the default; a relative path is rejected (the installer must not
 * guess a working directory), and unsafe roots are rejected before any write.
 */
export function resolveOcr3Root(value: string | undefined = nativeState(OcrInstallSettings).configuredRoot): string {
  const raw = value?.trim() ?? ''
  if (raw === '') return assertManagedOcr3Root(defaultOcr3Root())
  const expanded = expandHome(raw)
  if (!isAbsolute(expanded)) throw new OcrInstallError('invalid_root', 'The OCR install directory must be an absolute path.', 400)
  return assertManagedOcr3Root(resolve(expanded))
}

function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/** Resolve symlinked ancestors even when the leaf does not exist yet. */
function canonical(path: string): string {
  let current = resolve(path)
  const tail: string[] = []
  for (;;) {
    try {
      return resolve(realpathSync(current), ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * Refuse roots whose removal could delete the library, the DSH home or the
 * legacy install. A configured-but-unsafe directory fails the API rather than
 * falling back silently to a path the operator did not choose.
 */
export function assertManagedOcr3Root(root: string): string {
  const resolved = resolve(root)
  if (dirname(resolved) === resolved) throw new OcrInstallError('invalid_root', 'Refusing the filesystem root as the OCR install directory.', 400)
  if (resolved.split(/[\\/]+/).filter(Boolean).length < 2) throw new OcrInstallError('invalid_root', 'The OCR install directory is too close to the filesystem root.', 400)
  // Compare real paths, not just strings: a configured directory whose
  // ancestor is a symlink into the legacy install must be rejected before any
  // recursive removal could follow that link.
  const target = canonical(resolved)
  const home = canonical(dshHome())
  const storages = canonical(join(dshHome(), 'storages'))
  const legacy = canonical(legacyOcr3Root())
  if (target === home || target === storages || target === legacy) {
    throw new OcrInstallError('invalid_root', 'The OCR install directory must not be DSH home, its storages directory or the legacy OCR install.', 400)
  }
  if (inside(target, home) || inside(target, storages)) {
    throw new OcrInstallError('invalid_root', 'The OCR install directory must not contain DSH home or its storages directory.', 400)
  }
  if (inside(target, legacy) || inside(legacy, target)) {
    throw new OcrInstallError('invalid_root', 'The managed OCR install must not overlap the legacy OCR install.', 400)
  }
  // Only the dedicated default may live under DSH home/storages. A configured
  // path like storages/<library>/raw would otherwise let remove() delete the
  // knowledge store it sits in.
  const managedDefault = canonical(defaultOcr3Root())
  if (target !== managedDefault && (inside(home, target) || inside(storages, target))) {
    throw new OcrInstallError('invalid_root', 'The OCR install directory must be outside DSH home and its storages unless it is the default managed root.', 400)
  }
  return resolved
}

/** Resolved managed install root; throws for an unsafe configured path. */
export function managedOcr3Root(): string {
  return resolveOcr3Root()
}

export interface Ocr3Paths {
  /** Managed install root (the `ocr3` directory itself). */
  root: string
  downloads: string
  /** `releases/` parent. */
  releaseRoot: string
  /** `releases/<worker sha256>/`. */
  release: string
  packageDir: string
  venvDir: string
  python: string
  modelDir: string
  receipt: string
  /** Ownership marker; required before removal. */
  marker: string
}

export function ocr3Paths(root: string): Ocr3Paths {
  const release = join(root, 'releases', ocr3Pin.release.worker.sha256)
  return {
    root,
    downloads: join(root, 'downloads'),
    releaseRoot: join(root, 'releases'),
    release,
    packageDir: join(release, 'package'),
    venvDir: join(release, 'venv'),
    python: join(release, 'venv', 'bin', 'python'),
    modelDir: join(root, 'models', ocr3Pin.revision),
    receipt: join(release, 'runtime.json'),
    marker: join(root, 'managed.json'),
  }
}

function isAsset(file: { bytes?: unknown; sha256?: unknown } | undefined): file is Ocr3PinnedAsset {
  return Number.isSafeInteger(file?.bytes) && (file?.bytes as number) > 0 && /^[0-9a-f]{64}$/.test(String(file?.sha256))
}

/**
 * Verify the release pin is internally consistent and immutable. This runs
 * before every install so a hand-edited pin (or a packaged regression) can
 * never silently download an unpinned URL.
 */
export function verifyOcr3Pin(entry: Ocr3Pin = ocr3Pin): void {
  const rel = entry.release
  const immutable = (file: Ocr3PinnedUrlAsset | undefined): boolean =>
    file !== undefined && isAsset(file) && typeof file.url === 'string' &&
    file.url.startsWith('https://raw.githubusercontent.com/' + entry.repository + '/' + rel.commit + '/')
  if (entry.repository !== 'averyjohnkucan-arch/ovis-ocr3-pipeline' || rel === undefined ||
      !/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-.][0-9A-Za-z.-]+)?$/.test(rel.tag) ||
      !/^[0-9a-f]{40}$/.test(rel.commit) || typeof rel.profile !== 'string' || rel.profile === '' ||
      !isAsset(rel.worker) || typeof rel.worker.name !== 'string' ||
      !/^ovisocr3_pipeline-[\w.+-]+-py3-none-any\.whl$/.test(rel.worker.name) ||
      !immutable(rel.manifest) || !immutable(rel.runtimeLock) || !/^[a-f0-9]{64}$/.test(rel.runtimeLock.lockSha256) ||
      ![rel.hardware?.compute, rel.hardware?.memoryMiB, rel.hardware?.driver].every(value => Number.isFinite(value) && (value as number) > 0)) {
    throw new OcrInstallError('invalid_pin', 'The bundled OvisOCR3 release pin is incomplete; refusing to download anything.', 500)
  }
  if (!/^[0-9a-f]{40}$/.test(entry.revision) || !Number.isSafeInteger(entry.weightBytes) || entry.weightBytes <= 0 || !/^[0-9a-f]{64}$/.test(entry.weightSha256)) {
    throw new OcrInstallError('invalid_pin', 'The bundled OvisOCR3 model pin is incomplete; refusing to download anything.', 500)
  }
}

/** Verify the uv/Python bootstrap pin (the only non-release download). */
export function verifyBootstrapPin(entry: Ocr3BootstrapPin = ocr3Bootstrap): void {
  if (!/^https:\/\/files\.pythonhosted\.org\/.+\.whl$/.test(entry.url) || !isAsset(entry) ||
      !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.uv_version) || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.python_version)) {
    throw new OcrInstallError('invalid_pin', 'The bundled Python bootstrap pin is incomplete; refusing to download anything.', 500)
  }
}

function fileIdentity(path: string): string {
  const file = statSync(path, { bigint: true })
  if (!file.isFile()) throw new Error('Not a regular file: ' + path)
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

function runtimeIdentities(paths: Pick<OcrInstall, 'python' | 'packageDir' | 'modelDir'>): string[] {
  return [
    fileIdentity(paths.python),
    fileIdentity(join(paths.packageDir, 'ovisocr3_pipeline', 'cli.py')),
    fileIdentity(join(paths.modelDir, 'model.safetensors')),
  ]
}

export interface Ocr3RuntimeReceipt {
  schema: 1
  python: string
  worker: string
  revision: string
  profile: string
  tag: string
  modelDir: string
  installedAt: number
  /** [interpreter, cli.py, model.safetensors] identities. */
  files: string[]
}

function readReceipt(path: string): Ocr3RuntimeReceipt | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Ocr3RuntimeReceipt>
    if (value.schema !== 1 || typeof value.python !== 'string' || typeof value.modelDir !== 'string' ||
        typeof value.worker !== 'string' || typeof value.revision !== 'string' || typeof value.profile !== 'string' ||
        typeof value.tag !== 'string' || !Array.isArray(value.files) || value.files.length !== 3 ||
        !value.files.every(item => typeof item === 'string')) return undefined
    return value as Ocr3RuntimeReceipt
  } catch {
    return undefined
  }
}

/** Write a small JSON receipt atomically (0600, fsynced, rename). */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(value))
    await handle.sync()
  } finally {
    await handle.close()
  }
  try { await rename(temp, path) }
  finally { await rm(temp, { force: true }) }
}

/**
 * Find a ready managed install. The receipt is the source of truth: a release
 * directory without one (or whose identity changed) is not advertised, so a
 * crashed install never makes OCR look available.
 */
export function findManagedOcr3Install(root: string = managedOcr3Root()): OcrInstall | undefined {
  try {
    if (!isAbsolute(root)) return undefined
    const paths = ocr3Paths(root)
    const realRoot = realpathSync(root)
    const releases = join(realRoot, 'releases')
    if (realpathSync(paths.releaseRoot) !== releases) return undefined
    const candidates = [paths.release]
    try {
      for (const name of readdirSync(paths.releaseRoot).sort()) candidates.push(join(paths.releaseRoot, name))
    } catch {
      // No releases directory yet.
    }
    for (const releaseDir of [...new Set(candidates)]) {
      if (!lstatSync(releaseDir, { throwIfNoEntry: false })?.isDirectory()) continue
      const receiptPath = join(releaseDir, 'runtime.json')
      if (!lstatSync(receiptPath, { throwIfNoEntry: false })?.isFile()) continue
      const receipt = readReceipt(receiptPath)
      if (receipt === undefined || receipt.worker !== ocr3Pin.release.worker.sha256 ||
          receipt.revision !== ocr3Pin.revision || receipt.profile !== ocr3Pin.release.profile ||
          receipt.tag !== ocr3Pin.release.tag ||
          receipt.python !== join(releaseDir, 'venv', 'bin', 'python') ||
          receipt.modelDir !== paths.modelDir) continue
      const packageDir = join(releaseDir, 'package')
      const worker = join(packageDir, 'ovisocr3_pipeline', 'cli.py')
      if (!existsSync(receipt.python) || !existsSync(worker) ||
          !existsSync(join(receipt.modelDir, 'ovisocr3-installed.json')) ||
          !existsSync(join(receipt.modelDir, 'model.safetensors'))) continue
      // uv links venv/bin/python to the managed CPython. Model files can
      // likewise be verified cache links, but their directory is always local.
      const release = join(releases, basename(releaseDir))
      const interpreter = realpathSync(receipt.python)
      if ((!inside(release, interpreter) && !inside(join(realRoot, 'interpreters'), interpreter)) ||
          realpathSync(dirname(receipt.python)) !== join(release, 'venv', 'bin') ||
          realpathSync(worker) !== join(release, 'package', 'ovisocr3_pipeline', 'cli.py') ||
          realpathSync(receipt.modelDir) !== join(realRoot, 'models', ocr3Pin.revision)) continue
      const identities = runtimeIdentities({ python: receipt.python, packageDir, modelDir: receipt.modelDir })
      if (identities.some((identity, index) => identity !== receipt.files[index])) continue
      return { python: receipt.python, packageDir, modelDir: receipt.modelDir, source: 'managed', releaseDir }
    }
  } catch {
    // Missing/partial install: not ready.
  }
  return undefined
}

function legacyFile(path: string, executable = false): boolean {
  try {
    const file = statSync(path)
    if (!file.isFile() || !file.size) return false
    accessSync(path, executable ? constants.X_OK : constants.R_OK)
    return true
  } catch { return false }
}

/** Find a complete legacy layout without modifying it or starting a worker. */
export function findLegacyOcr3Install(root: string = legacyOcr3Root()): OcrInstall | undefined {
  try {
    const releases = readdirSync(join(root, 'releases'))
    const modelIds = readdirSync(join(root, 'models'))
    const modelDir = modelIds
      .map(id => join(root, 'models', id))
      .find(dir => legacyFile(join(dir, 'ovisocr3-installed.json')) && legacyFile(join(dir, 'model.safetensors')))
    if (modelDir === undefined) return undefined
    for (const id of releases) {
      const release = join(root, 'releases', id)
      const python = join(release, 'venv', 'bin', 'python')
      const packageDir = join(release, 'package')
      if (legacyFile(python, true) && legacyFile(join(packageDir, 'ovisocr3_pipeline', 'cli.py'))) {
        return { python, packageDir, modelDir, source: 'legacy', releaseDir: release }
      }
    }
  } catch {
    // No legacy install.
  }
  return undefined
}

/** Build the runtime receipt for a freshly committed install. */
export function ocr3Receipt(paths: Pick<Ocr3Paths, 'python' | 'packageDir' | 'modelDir'>, installedAt = Date.now()): Ocr3RuntimeReceipt {
  const install = { python: paths.python, packageDir: paths.packageDir, modelDir: paths.modelDir }
  return {
    schema: 1,
    python: paths.python,
    worker: ocr3Pin.release.worker.sha256,
    revision: ocr3Pin.revision,
    profile: ocr3Pin.release.profile,
    tag: ocr3Pin.release.tag,
    modelDir: paths.modelDir,
    installedAt,
    files: runtimeIdentities(install),
  }
}

/**
 * Local model directories that may already contain this pinned revision
 * (environment overrides, the previous plugin's cache and the Hugging Face
 * hub snapshot). Files are hash-checked before a hard/symbolic link is made, so
 * a stale cache can only save bandwidth, never substitute different weights.
 */
export function ocr3ModelCaches(): string[] {
  const hub = process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(homedir(), '.cache', 'huggingface'), 'hub')
  return [...new Set([
    process.env.DSH_KNOWLEDGE_OCR3_MODEL_DIR,
    process.env.OVIS_OCR3_MODEL_DIR,
    join(homedir(), '.cache', 'ovisocr3', ocr3Pin.revision),
    join(hub, 'models--ATH-MaaS--OvisOCR3', 'snapshots', ocr3Pin.revision),
  ].filter((value): value is string => typeof value === 'string' && value.trim() !== ''))]
}

/** GitHub release download base for the pinned worker wheel. */
export function ocr3ReleaseBase(): string {
  return 'https://github.com/' + ocr3Pin.repository + '/releases/download/' + ocr3Pin.release.tag + '/'
}

export interface Ocr3ModelManifest {
  repo: string
  tag: string
  source: string
  revision: string
  weight: {
    path: string
    bytes: number
    sha256: string
    parts: Array<{ name: string; offset: number; bytes: number; sha256: string }>
  }
  support: {
    name: string
    bytes: number
    sha256: string
    files: Array<{ path: string; bytes: number; sha256: string }>
  }
}

function safeManifestPath(path: unknown, basenameOnly = false): boolean {
  if (typeof path !== 'string' || /[\\:\x00-\x1f]/.test(path)) return false
  const parts = path.split('/')
  return (!basenameOnly || parts.length === 1) && parts.every(part => part !== '' && part !== '.' && part !== '..')
}

/**
 * Reject a downloaded model manifest whose model identity differs from the
 * release pin. The manifest is fetched over HTTPS from an immutable commit and
 * hash-verified; this second check binds it to the worker/revision the plugin
 * will actually run.
 */
export function validateOcr3Manifest(manifest: Partial<Ocr3ModelManifest>): asserts manifest is Ocr3ModelManifest {
  const parts = manifest.weight?.parts
  const files = manifest.support?.files
  const sum = Array.isArray(parts) ? parts.reduce((total, part) => total + (Number.isFinite(part?.bytes) ? part.bytes : 0), 0) : -1
  if (manifest.repo !== ocr3Pin.repository || manifest.tag !== ocr3Pin.release.tag ||
      manifest.source !== ocr3Pin.model || manifest.revision !== ocr3Pin.revision ||
      manifest.weight?.path !== 'model.safetensors' || manifest.weight.sha256 !== ocr3Pin.weightSha256 ||
      manifest.weight.bytes !== ocr3Pin.weightBytes || !Array.isArray(parts) || parts.length === 0 || sum !== ocr3Pin.weightBytes ||
      !parts.every(part => safeManifestPath(part?.name, true) && Number.isSafeInteger(part.offset) && Number.isSafeInteger(part.bytes) && part.bytes > 0 && /^[0-9a-f]{64}$/.test(part.sha256)) ||
      !manifest.support || !safeManifestPath(manifest.support.name, true) || !Number.isSafeInteger(manifest.support.bytes) || (manifest.support.bytes as number) <= 0 ||
      !/^[0-9a-f]{64}$/.test(String(manifest.support.sha256)) || !Array.isArray(files) ||
      !files.every(file => safeManifestPath(file?.path) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && /^[0-9a-f]{64}$/.test(file.sha256))) {
    throw new OcrInstallError('invalid_manifest', 'The OCR3 worker and model pins differ.', 500)
  }
}

class OcrInstallSettings {
  configuredRoot: string | undefined
  rootGeneration = 0
}
