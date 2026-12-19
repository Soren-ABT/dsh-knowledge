/**
 * Managed Python toolchain for the OvisOCR3 installer.
 *
 * The fork's installer downloads a pinned `uv` wheel, extracts its binary and
 * uses it to install a private CPython 3.12 under the managed root. Nothing is
 * installed into the user's Python; the uv wheel and its SHA-256 are pinned in
 * `runtime/ocr3/bootstrap.json`.
 * @module dsh-knowledge/knowledge/ocr3-python
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import JSZip from 'jszip'
import { downloadPinnedAsset } from './ocr3-download.js'
import { ocr3Bootstrap, OcrInstallError, verifyBootstrapPin } from './ocr3-release.js'
import { runOcr3Command } from './ocr3-process.js'

export interface ManagedPython {
  /** Absolute path to the private interpreter. */
  python: string
  /** Absolute path to the extracted uv binary. */
  uv: string
  /** Environment shared by every managed Python invocation. */
  env: NodeJS.ProcessEnv
}

function interpreter(dir: string): string | undefined {
  try {
    const prefix = `cpython-${ocr3Bootstrap.python_version}-`
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
      const python = join(dir, entry.name, 'bin', 'python3.12')
      if (existsSync(python)) return python
    }
  } catch {
    // No interpreters directory yet.
  }
  return undefined
}

/**
 * Ensure the pinned uv binary and a private CPython are present. A failure
 * leaves only the verified bootstrap cache behind; no release directory or
 * receipt is created (the installer commits those atomically at the end).
 */
export async function prepareManagedPython(
  root: string,
  report: (message: string) => void,
  signal: AbortSignal,
): Promise<ManagedPython> {
  verifyBootstrapPin()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONPATH: '',
    UV_NO_MODIFY_PATH: '1',
    HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
  }
  const prefix = join(root, `bootstrap-${ocr3Bootstrap.uv_version}`)
  const uv = join(prefix, 'uv')
  if (!existsSync(uv)) {
    report('Downloading the verified Python installer')
    await mkdir(prefix, { recursive: true, mode: 0o700 })
    const wheel = join(root, 'downloads', `uv-${ocr3Bootstrap.uv_version}-${ocr3Bootstrap.platform}.whl`)
    await downloadPinnedAsset(ocr3Bootstrap.url, wheel, ocr3Bootstrap, () => {}, signal)
    const archive = await JSZip.loadAsync(await readFile(wheel))
    const binary = await archive.file(`uv-${ocr3Bootstrap.uv_version}.data/scripts/uv`)?.async('nodebuffer')
    if (binary === undefined || binary.length === 0) {
      throw new OcrInstallError('bootstrap_failed', 'The verified Python installer does not contain the uv binary.', 500)
    }
    const stage = join(prefix, `.uv-${randomUUID()}.partial`)
    try {
      await writeFile(stage, binary, { mode: 0o700 })
      await chmod(stage, 0o700)
      await rename(stage, uv)
    } finally {
      await rm(stage, { force: true })
    }
  }
  const dir = join(root, 'interpreters')
  let python = interpreter(dir)
  if (python === undefined) {
    report(`Installing private Python ${ocr3Bootstrap.python_version}`)
    await runOcr3Command(
      uv,
      ['--no-config', 'python', 'install', ocr3Bootstrap.python_version, '--no-bin', '--install-dir', dir],
      { env, signal },
    )
    python = interpreter(dir)
    if (python === undefined) {
      throw new OcrInstallError('bootstrap_failed', 'The managed Python installation did not produce an interpreter.', 500)
    }
  }
  return { python, uv, env }
}
