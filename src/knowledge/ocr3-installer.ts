/**
 * Managed OvisOCR3 installer.
 *
 * A single state machine drives `idle → downloading → verifying → installing → finalizing →
 * ready`, with `error` after a failure and a cancellable abort at any point.
 * All downloads come from the pin in `runtime/ocr3/release.json`; the browser
 * never supplies a URL. The release is staged under `.staging-<uuid>` and only
 * becomes discoverable after `runtime.json` is written atomically, so a failed
 * or killed install cannot look ready. Partial model downloads are retained
 * for a safe retry, but are not registered until the worker writes its own
 * `ovisocr3-installed.json` and the final receipt lands.
 *
 * The legacy `knowledge-markdown-v1/ocr/ocr3` install is read-only here:
 * discovery may prefer a managed install, but removal refuses to touch it.
 * @module dsh-knowledge/knowledge/ocr3-installer
 */

import { lockOcr3Root } from './ocr3-lock.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { link, lstat, mkdir, readFile, readdir, rename, rm, symlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  assertManagedOcr3Root,
  findLegacyOcr3Install,
  findManagedOcr3Install,
  ocr3ModelCaches,
  ocr3Paths,
  ocr3Pin,
  ocr3Receipt,
  ocr3ReleaseBase,
  OcrInstallError,
  validateOcr3Manifest,
  verifyOcr3Pin,
  writeJsonAtomic,
  type Ocr3ModelManifest,
  type Ocr3Paths,
  type Ocr3PinnedAsset,
  type OcrInstall,
} from './ocr3-release.js'
import { downloadPinnedAsset, verifyPinnedAsset, type DownloadProgress } from './ocr3-download.js'
import { prepareManagedPython, type ManagedPython } from './ocr3-python.js'
import { runOcr3Command, type RunOcr3Options } from './ocr3-process.js'

export type OcrInstallState = 'idle' | 'downloading' | 'verifying' | 'installing' | 'finalizing' | 'ready' | 'error'

export interface OcrRemovalTarget { root: string; revision: string }

function ownsRoot(root: string, marker: { schema?: unknown; owner?: unknown; root?: unknown } | null | undefined): boolean {
  return marker?.schema === 1 && marker.owner === OWNER && marker.root === root
}

// Bind the confirmation to the directory, ownership marker and atomic release
// receipt. Older and incomplete installations may lack a release receipt.
function installRevision(root: string): string | undefined {
  const { marker, receipt } = ocr3Paths(root)
  try {
    const hash = createHash('sha256').update(root)
    for (const path of [root, marker, receipt]) {
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!info && path === receipt) continue
      if (!info || (path === root ? !info.isDirectory() : !info.isFile())) return undefined
      if (path === marker && !ownsRoot(root, JSON.parse(readFileSync(marker, 'utf8')))) return undefined
      hash.update(`|${info.dev}:${info.ino}:${info.birthtimeNs}`)
      if (path !== root) hash.update(`:${info.ctimeNs}:${info.mtimeNs}:${info.size}`)
    }
    return hash.digest('hex')
  } catch { return undefined }
}

export interface OcrInstallStatus {
  supported?: boolean
  revision?: string
  state: OcrInstallState
  /** 0–100, monotonic within one install. */
  progress: number
  /** Bytes of pinned release/model payloads accepted so far. */
  receivedBytes: number
  /** Pinned release + model payload bytes (the venv/runtime packages are not counted). */
  totalBytes: number
  message: string
  /** Effective managed install root. */
  root: string
  /** An owned directory can be removed even when installation was interrupted. */
  removable?: boolean
  /** True when the ready install is the managed one. */
  managed: boolean
  /** True when the previous plugin's install makes OCR available. */
  legacyDetected: boolean
}

export interface Ocr3InstallerDeps {
  download: (url: string, path: string, asset: Ocr3PinnedAsset, report: DownloadProgress, signal: AbortSignal) => Promise<void>
  verify: (path: string, asset: Ocr3PinnedAsset, signal?: AbortSignal) => Promise<boolean>
  preparePython: (root: string, report: (message: string) => void, signal: AbortSignal) => Promise<ManagedPython>
  run: (command: string, args: readonly string[], options: RunOcr3Options) => Promise<void>
  findManaged: (root: string) => OcrInstall | undefined
  findLegacy: () => OcrInstall | undefined
  platformSupported: () => boolean
  /** Candidate directories that may already hold this exact model revision. */
  modelCaches: () => string[]
}

export interface Ocr3InstallerOptions {
  /** Resolve (and validate) the managed root; throws `OcrInstallError` when unsafe. */
  root: () => string
  deps?: Partial<Ocr3InstallerDeps>
  /** Hold off new requests after eligibility and ownership are confirmed. */
  beginChange?: () => Promise<() => void>
  /** Called after a managed install commits or is removed (drop discovery caches). */
  onInstalled?: () => void
  /** Observability hook; also makes state transitions deterministic in tests. */
  onState?: (status: OcrInstallStatus) => void
}

interface LiveStatus {
  state: OcrInstallState
  progress: number
  receivedBytes: number
  totalBytes: number
  message: string
}

const OWNER = 'dsh-knowledge/ocr3'
const STALE_MS = 24 * 3600_000

const defaults: Ocr3InstallerDeps = {
  download: downloadPinnedAsset,
  verify: verifyPinnedAsset,
  preparePython: prepareManagedPython,
  run: runOcr3Command,
  findManaged: root => findManagedOcr3Install(root),
  findLegacy: () => findLegacyOcr3Install(),
  platformSupported: () => process.platform === 'linux' && process.arch === 'x64',
  modelCaches: () => ocr3ModelCaches(),
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class Ocr3Installer {
  private readonly deps: Ocr3InstallerDeps
  private readonly rootProvider: () => string
  private readonly onInstalled?: () => void
  private readonly onState?: (status: OcrInstallStatus) => void
  private live: LiveStatus = { state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: '' }
  private liveRoot?: string
  private removing = false
  private readonly beginChange?: Ocr3InstallerOptions['beginChange']
  private controller?: AbortController
  private task?: Promise<void>
  // Model progress helpers, reset at the start of every install.
  private modelTotal = 0
  private modelReceived = 0
  private partBytes = new Map<string, number>()
  private countedParts = new Set<string>()
  private countedSupport = false
  private countedWeight = false

  constructor(options: Ocr3InstallerOptions) {
    this.rootProvider = options.root
    this.onInstalled = options.onInstalled
    this.beginChange = options.beginChange
    this.onState = options.onState
    this.deps = { ...defaults, ...options.deps }
  }

  get supported(): boolean { return this.deps.platformSupported() }

  /** True while a background install owns the lock/staging directory. */
  get running(): boolean {
    return this.removing || this.controller !== undefined
  }

  /** Current status; a ready managed/legacy install wins over stale error text. */
  status(): OcrInstallStatus {
    return { ...this.snapshot(), supported: this.supported }
  }

  private snapshot(): OcrInstallStatus {
    let root: string
    try {
      root = this.rootProvider()
    } catch (error) {
      return {
        state: 'error', progress: 0, receivedBytes: 0, totalBytes: 0, root: '',
        managed: false, legacyDetected: false, message: errorMessage(error),
      }
    }
    let legacyDetected = false
    try { legacyDetected = this.deps.findLegacy() !== undefined } catch { legacyDetected = false }
    if (this.liveRoot !== root && !this.running) {
      this.liveRoot = root
      this.live = { state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: '' }
    }
    if (this.controller && this.live.state !== 'ready') return { ...this.live, root, managed: false, legacyDetected }
    let managed = false
    try { managed = this.deps.findManaged(root) !== undefined } catch { managed = false }
    const revision = installRevision(root)
    const removal = { revision, removable: !!revision }
    if (managed) {
      return {
        ...removal,
        state: 'ready', progress: 100, receivedBytes: this.live.totalBytes, totalBytes: this.live.totalBytes,
        root, managed: true, legacyDetected, message: 'OvisOCR3 is ready (managed install)',
      }
    }
    if (legacyDetected) {
      return {
        ...removal,
        state: 'ready', progress: 100, receivedBytes: this.live.totalBytes, totalBytes: this.live.totalBytes,
        root, managed: false, legacyDetected: true, message: 'OvisOCR3 detected (legacy install)',
      }
    }
    if (this.live.state === 'ready') this.live = { state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: '' }
    if (this.live.state === 'error') return { ...this.live, root, ...removal, managed: false, legacyDetected }
    return { ...this.live, ...removal, state: 'idle', progress: 0, root, managed: false, legacyDetected }
  }

  /**
   * Start an install in the background and return the first status snapshot.
   * Concurrent/ready installs are rejected with 409 (and a detected legacy
   * install is left alone).
   */
  install(): OcrInstallStatus {
    if (this.running) {
      throw new OcrInstallError('install_running', 'An OvisOCR3 installation is already running.', 409)
    }
    const current = this.status()
    if (current.state === 'ready') {
      throw new OcrInstallError(
        'already_installed',
        current.legacyDetected && !current.managed
          ? 'A legacy OvisOCR3 install is already detected; the managed installer does not modify or replace it.'
          : 'OvisOCR3 is already installed.',
        409,
      )
    }
    const root = assertManagedOcr3Root(this.rootProvider())
    if (!this.deps.platformSupported()) {
      throw new OcrInstallError('unsupported_platform', 'Managed OvisOCR3 requires Linux x86-64.', 409)
    }
    verifyOcr3Pin()
    this.modelTotal = 0
    this.modelReceived = 0
    this.partBytes.clear()
    this.countedParts.clear()
    this.countedSupport = false
    this.countedWeight = false
    const controller = new AbortController()
    this.controller = controller
    this.live = {
      state: 'downloading', progress: 0, receivedBytes: 0, totalBytes: this.pinnedBytes() + ocr3Pin.weightBytes,
      message: 'Starting the OvisOCR3 installation',
    }
    this.publish()
    this.task = this.perform(root, controller.signal).finally(() => {
      this.task = undefined
      this.controller = undefined
      this.publish()
    })
    return this.status()
  }

  /** Abort the running install; the staging directory is removed by the task. */
  cancel(): OcrInstallStatus {
    if (!this.controller || this.live.state === 'finalizing' || this.live.state === 'ready' || this.controller.signal.aborted) return this.status()
    this.update({ message: 'Cancelling the OCR installation' })
    this.controller.abort(new Error('Installation cancelled'))
    return this.status()
  }

  /** Remove only the managed install; the legacy install is never touched. */
  async remove(expected?: OcrRemovalTarget): Promise<{ removed: boolean; root: string }> {
    if (this.running) {
      throw new OcrInstallError('install_running', 'Cancel the running OvisOCR3 installation first.', 409)
    }
    const root = assertManagedOcr3Root(this.rootProvider())
    const reviewed = expected ?? { root, revision: installRevision(root) }
    const changed = () => new OcrInstallError('install_changed', 'The OCR installation changed. Review the current location before removing it.', 409)
    if (reviewed.root !== root) throw changed()
    this.removing = true
    let release: (() => void) | undefined
    let resume: (() => void) | undefined
    try {
      const paths = ocr3Paths(root)
      if (!await lstat(paths.marker).then(info => info.isFile(), () => false)) {
        throw new OcrInstallError('not_managed', 'No managed OvisOCR3 install was found. Legacy installs are never removed.', 409)
      }
      release = await this.lock(root)
      const marker = await readFile(paths.marker, 'utf8').then(value => JSON.parse(value)).catch(() => undefined)
      if (!ownsRoot(root, marker)) {
        throw new OcrInstallError('not_managed', 'The configured directory is not owned by this plugin. Refusing removal.', 409)
      }
      resume = await this.beginChange?.()
      if (this.rootProvider() !== root || !reviewed.revision || reviewed.revision !== installRevision(root)) throw changed()
      await rm(root, { recursive: true, force: true })
      this.live = { state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: 'OvisOCR3 was removed' }
      this.onInstalled?.()
      return { removed: true, root }
    } finally {
      resume?.()
      release?.()
      this.removing = false
    }
  }

  /** Cancel and wait; safe to call during plugin unload. */
  async dispose(): Promise<void> {
    if (this.live.state !== 'finalizing') this.controller?.abort(new Error('Knowledge closed'))
    await this.task?.catch(() => undefined)
  }

  private async perform(root: string, signal: AbortSignal): Promise<void> {
    const paths = ocr3Paths(root)
    const staging = join(root, `.staging-${randomUUID()}`)
    const stagingRelease = join(staging, 'release')
    const stagingPackage = join(stagingRelease, 'package')
    let releaseLock: (() => void) | undefined
    let resume: (() => void) | undefined
    let ownsStaging = false
    let committed = false
    try {
      await mkdir(dirname(root), { recursive: true, mode: 0o700 })
      releaseLock = await this.lock(root)
      if (this.deps.findManaged(root) || this.deps.findLegacy()) throw new OcrInstallError('already_installed', 'OvisOCR3 is already installed.', 409)
      await mkdir(root, { recursive: true, mode: 0o700 })
      // Never adopt an arbitrary non-empty directory: this plugin later removes
      // the whole root, so only a fresh directory or one carrying our marker is
      // installable.
      const entries = await readdir(root)
      const managed = entries.includes(basename(paths.marker))
      if (entries.length && (!managed || !(await lstat(paths.marker)).isFile())) {
        throw new OcrInstallError(
          'foreign_root',
          'The configured OCR install directory is not empty and is not owned by this plugin. Choose an empty directory.',
          409,
        )
      }
      await this.ensureMarker(paths)
      signal.throwIfAborted()
      resume = await this.beginChange?.()
      signal.throwIfAborted()
      if (managed) await this.cleanStaging(root)
      await mkdir(staging, { mode: 0o700 })
      ownsStaging = true
      await writeJsonAtomic(join(staging, 'owner.json'), { owner: OWNER, root, name: basename(staging) })
      await mkdir(stagingPackage, { recursive: true, mode: 0o700 })

      const release = await this.download(paths, signal)
      this.update({ state: 'verifying', progress: 2, message: 'Verifying the pinned OvisOCR3 release' })
      signal.throwIfAborted()
      this.update({ state: 'installing', progress: 2, message: 'Preparing the private Python environment' })
      const python = await this.deps.preparePython(root, message => this.report(message), signal)
      signal.throwIfAborted()

      this.report('Installing the pinned OvisOCR3 worker wheel')
      await this.deps.run(python.uv, [
        '--no-config', 'pip', 'install', '--no-deps', '--no-index', '--reinstall',
        '--python', python.python, '--target', stagingPackage, release.wheelPath,
      ], { env: python.env, signal, onLine: line => this.report(line) })
      signal.throwIfAborted()
      // The wheel must contain exactly the hash-verified manifest we validated.
      const embedded = join(stagingPackage, 'ovisocr3_pipeline', 'model-assets.json')
      if (!(await this.deps.verify(embedded, ocr3Pin.release.manifest, signal))) {
        throw new OcrInstallError('worker_mismatch', 'The worker wheel contains a different OvisOCR3 asset manifest.', 500)
      }

      await mkdir(paths.modelDir, { recursive: true, mode: 0o700 })
      this.prepareModelProgress(release.manifest)
      // Reuse an already verified local copy of this exact revision instead of
      // re-downloading 1.7 GB. The worker still verifies every file's SHA-256.
      await this.linkCachedModel(paths.modelDir, release.manifest, signal)
      this.report('Downloading and verifying the pinned OvisOCR3 model')
      await this.deps.run(python.python, ['-m', 'ovisocr3_pipeline', 'install', '--model-dir', paths.modelDir], {
        env: { ...python.env, PYTHONPATH: stagingPackage, PYTHONUNBUFFERED: '1' },
        cwd: stagingPackage,
        signal,
        onLine: line => this.observe(line, release.manifest),
      })
      signal.throwIfAborted()
      // The worker reports each payload as it starts; its exit code means the
      // whole set was assembled and hash-verified.
      this.modelReceived = this.modelTotal
      this.update({ progress: 92, message: 'Pinned OCR3 model verified' })

      this.report('Creating the private OCR3 inference environment')
      await this.deps.run(python.uv, ['--no-config', 'venv', '--python', python.python, join(stagingRelease, 'venv')],
        { env: python.env, signal, onLine: line => this.report(line) })
      const stagingPython = join(stagingRelease, 'venv', 'bin', 'python')
      signal.throwIfAborted()
      this.update({ progress: 94, message: 'Installing the pinned OvisOCR3 inference runtime' })
      const runtime = ['--no-config', 'pip', 'install', '--python', stagingPython, '--index-url', 'https://pypi.org/simple']
      if (release.runtimeLockPath !== undefined) {
        if (ocr3Pin.release.runtimeLock?.requireHashes === true) runtime.push('--require-hashes')
        runtime.push('--requirement', release.runtimeLockPath)
      } else {
        runtime.push(release.wheelPath + '[inference]')
      }
      await this.deps.run(python.uv, runtime, { env: python.env, signal, onLine: line => this.report(line) })
      signal.throwIfAborted()
      this.update({ progress: 98, message: 'Running the OCR3 setup check' })
      await this.deps.run(stagingPython, ['-m', 'ovisocr3_pipeline', 'doctor', '--model-dir', paths.modelDir], {
        env: { ...python.env, PYTHONPATH: stagingPackage }, cwd: stagingPackage, signal, onLine: line => this.report(line),
      })
      signal.throwIfAborted()

      // Commit: a release becomes visible only after its receipt is written.
      await rm(paths.release, { recursive: true, force: true })
      signal.throwIfAborted()
      await mkdir(paths.releaseRoot, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      await rename(stagingRelease, paths.release)
      try {
        signal.throwIfAborted()
        // Publication is atomic. Once begun, cancel and shutdown must let
        // the receipt finish or report the actual publication failure.
        this.update({ state: 'finalizing', progress: 99, message: 'Publishing the verified OCR installation' })
        await writeJsonAtomic(paths.receipt, ocr3Receipt(paths))
      } catch (error) {
        await rm(paths.release, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
      committed = true
      this.live = {
        state: 'ready', progress: 100, receivedBytes: this.live.totalBytes, totalBytes: this.live.totalBytes,
        message: 'OvisOCR3 installed',
      }
      this.onInstalled?.()
    } catch (error) {
      if (signal.aborted) {
        this.live = { state: 'idle', progress: 0, receivedBytes: 0, totalBytes: 0, message: 'Installation cancelled.' }
      } else {
        this.live = {
          state: 'error', progress: this.live.progress,
          receivedBytes: this.live.receivedBytes, totalBytes: this.live.totalBytes,
          message: `OCR installation failed: ${errorMessage(error)}`,
        }
      }
    } finally {
      // No staging directory survives: committed releases were renamed out,
      // partial model data lives under models/<revision> and is not registered.
      if (ownsStaging) await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      resume?.()
      releaseLock?.()
      this.update({})
      if (committed) this.live = { ...this.live, state: 'ready', progress: 100 }
    }
  }

  private pinnedBytes(): number {
    return ocr3Pin.release.worker.bytes + ocr3Pin.release.manifest.bytes + (ocr3Pin.release.runtimeLock?.bytes ?? 0)
  }

  private async download(paths: Ocr3Paths, signal: AbortSignal): Promise<{
    manifest: Ocr3ModelManifest
    wheelPath: string
    runtimeLockPath?: string
  }> {
    const { worker, manifest, runtimeLock } = ocr3Pin.release
    const pinned = this.pinnedBytes()
    this.live = {
      state: 'downloading', progress: 0, receivedBytes: 0, totalBytes: pinned + ocr3Pin.weightBytes,
      message: 'Downloading the pinned OvisOCR3 release',
    }
    this.publish()
    const received = new Map<string, number>()
    const track = (key: string): DownloadProgress => (bytes) => {
      received.set(key, bytes)
      const sum = [...received.values()].reduce((total, value) => total + value, 0)
      this.update({
        receivedBytes: Math.min(pinned, sum),
        progress: Math.min(2, Math.floor((Math.min(pinned, sum) / pinned) * 2)),
      })
    }
    const wheelPath = join(paths.downloads, basename(worker.name))
    await this.deps.download(ocr3ReleaseBase() + encodeURIComponent(worker.name), wheelPath, worker, track('worker'), signal)
    const manifestPath = join(paths.downloads, 'model-assets.json')
    await this.deps.download(manifest.url, manifestPath, manifest, track('manifest'), signal)
    let runtimeLockPath: string | undefined
    if (runtimeLock !== undefined) {
      runtimeLockPath = join(paths.downloads, 'requirements.txt')
      await this.deps.download(runtimeLock.url, runtimeLockPath, runtimeLock, track('runtime'), signal)
    }
    signal.throwIfAborted()
    // Defense in depth: the download function already verified, but a mocked
    // or future downloader must not be able to skip the pin.
    if (!(await this.deps.verify(wheelPath, worker, signal))) {
      throw new OcrInstallError('checksum_mismatch', 'The OvisOCR3 worker wheel failed its pinned SHA-256 check.', 500)
    }
    if (!(await this.deps.verify(manifestPath, manifest, signal)) ||
        (runtimeLock !== undefined && runtimeLockPath !== undefined && !(await this.deps.verify(runtimeLockPath, runtimeLock, signal)))) {
      throw new OcrInstallError('checksum_mismatch', 'A pinned OvisOCR3 release file failed its SHA-256 check.', 500)
    }
    const modelManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Ocr3ModelManifest
    validateOcr3Manifest(modelManifest)
    this.modelTotal = ocr3Pin.weightBytes + modelManifest.support.bytes
    this.modelReceived = 0
    this.update({
      receivedBytes: pinned,
      totalBytes: pinned + this.modelTotal,
      progress: 2,
      message: 'Downloaded and verified the pinned release files',
    })
    return { manifest: modelManifest, wheelPath, runtimeLockPath }
  }

  private prepareModelProgress(manifest: Ocr3ModelManifest): void {
    this.partBytes = new Map(manifest.weight.parts.map(part => [part.name, part.bytes]))
    this.modelTotal = ocr3Pin.weightBytes + manifest.support.bytes
  }

  private async linkCachedModel(modelDir: string, manifest: Ocr3ModelManifest, signal: AbortSignal): Promise<void> {
    const candidates = this.deps.modelCaches()
    if (candidates.length === 0) return
    for (const row of [manifest.weight, ...manifest.support.files]) {
      signal.throwIfAborted()
      const parts = row.path.split(/[\\/]/)
      if (isAbsolute(row.path) || row.path === '' || parts.some(part => part === '' || part === '.' || part === '..')) {
        throw new OcrInstallError('invalid_manifest', 'The OCR3 manifest contains an unsafe file path.', 500)
      }
      const target = join(modelDir, row.path)
      try {
        await lstat(target)
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      for (const candidate of candidates) {
        const source = resolve(candidate, row.path)
        if (source === target) continue
        let usable = false
        try { usable = await this.deps.verify(source, row, signal) } catch { usable = false }
        if (!usable) continue
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        try {
          await symlink(source, target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') break
          if (!['EPERM', 'ENOTSUP', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          try {
            await link(source, target)
          } catch (failure) {
            const code = (failure as NodeJS.ErrnoException).code
            if (code === 'EXDEV') continue
            if (code === 'EEXIST') break
            throw failure
          }
        }
        break
      }
    }
  }

  private observe(line: string, manifest: Ocr3ModelManifest): void {
    const prefix = 'Received payload bytes for '
    if (line.startsWith(prefix)) {
      const name = line.slice(prefix.length).trim()
      if (name === manifest.support.name) {
        if (!this.countedSupport) {
          this.countedSupport = true
          this.modelReceived += manifest.support.bytes
        }
      } else {
        const bytes = this.partBytes.get(name)
        if (bytes !== undefined && !this.countedParts.has(name)) {
          this.countedParts.add(name)
          this.modelReceived += bytes
        }
      }
      this.progressModel(name)
      return
    }
    if (line.startsWith('Verified existing model.safetensors')) {
      if (!this.countedWeight && this.countedParts.size === 0) {
        this.countedWeight = true
        this.modelReceived += ocr3Pin.weightBytes
      }
      this.progressModel(line)
      return
    }
    this.report(line)
  }

  private progressModel(message?: string): void {
    if (this.modelTotal <= 0) return
    const received = Math.min(this.modelTotal, this.modelReceived)
    this.update({
      progress: Math.min(92, 2 + Math.floor((received / this.modelTotal) * 90)),
      receivedBytes: this.pinnedBytes() + received,
      ...(message !== undefined ? { message: message.slice(0, 180) } : {}),
    })
  }

  private report(message: string): void {
    const text = message.trim()
    if (text === '' || text.length > 300) return
    if (!/^(Downloading|Downloaded|Installing|Installed|Building|Collecting|Using|Verified|Received|Resolved|Prepared|Audited|Successfully|Requirement|ERROR|error:)/i.test(text)) return
    this.update({ message: text })
  }

  private update(patch: Partial<LiveStatus>): void {
    this.live = { ...this.live, ...patch }
    this.publish()
  }

  private publish(): void {
    try { this.onState?.(this.status()) } catch { /* observability must not break installs */ }
  }

  private async ensureMarker(paths: Ocr3Paths): Promise<void> {
    try {
      const existing = JSON.parse(await readFile(paths.marker, 'utf8')) as { schema?: unknown; owner?: unknown; root?: unknown }
      if (!ownsRoot(paths.root, existing)) {
        throw new OcrInstallError('foreign_root', 'The configured directory is owned by a different installation; refusing to write into it.', 409)
      }
      return
    } catch (error) {
      if (error instanceof OcrInstallError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await writeJsonAtomic(paths.marker, {
      schema: 1, owner: OWNER, root: paths.root, createdAt: Date.now(),
      pin: { worker: ocr3Pin.release.worker.sha256, revision: ocr3Pin.revision, tag: ocr3Pin.release.tag },
    })
  }

  private async cleanStaging(root: string): Promise<void> {
    try {
      for (const name of await readdir(root)) {
        if (!/^\.staging-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(name)) continue
        const path = join(root, name)
        const info = await lstat(path).catch(() => undefined)
        if (!info?.isDirectory() || Date.now() - info.mtimeMs <= STALE_MS) continue
        const marker = await readFile(join(path, 'owner.json'), 'utf8').then(value => JSON.parse(value)).catch(() => undefined)
        if (marker?.owner === OWNER && marker.root === root && marker.name === name) await rm(path, { recursive: true, force: true })
      }
    } catch {
      // Root was just created.
    }
  }

  /** Keep a stable inode outside the removable root. SQLite serializes
   * owners across processes and connections. A crash releases the OS lock,
   * so no age cutoff, PID reuse or unlink race can evict a live owner. */
  private async lock(root: string): Promise<() => void> {
    const release = lockOcr3Root(root, 'write')
    const busy = () => new OcrInstallError('install_locked', 'Another process owns this OCR installation. Wait for it to finish.', 409)
    try {
      // Honor locks left by older installers. An unreadable owner may still
      // be writing its receipt. Only a confirmed dead PID permits takeover.
      const old = join(root, '.install.lock')
      const contents = await readFile(old, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (contents !== undefined) {
        const { pid } = JSON.parse(contents)
        if (!Number.isSafeInteger(pid) || pid <= 0) throw busy()
        try { process.kill(pid, 0); throw busy() }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw busy() }
        // A stale legacy lock alone cannot prove ownership of the root.
      }
      return release
    } catch {
      release()
      throw busy()
    }
  }
}
