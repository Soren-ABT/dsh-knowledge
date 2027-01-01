/** Move one model at a time. Owners and tokenizer directories can already
 * contain unrelated models at the destination, including after a partial move. */
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, utimes } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { mergeModelRegistrations } from './local-model-registry.js'
import { TOKENIZER_MARKER } from './local-tokenizer-cache.js'

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

function entryAt(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function isModel(path: string, tokenizer = false): Promise<boolean> {
  const entries = await readdir(path, { withFileTypes: true })
  if (tokenizer) return entries.some(item => item.isFile() && item.name === TOKENIZER_MARKER)
  if (entries.some(item => item.isFile() && item.name.endsWith('.onnx'))) return true
  // A hub repository can itself be named 'onnx'. Do not mistake its
  // owner for a model and move that owner's other repositories with it.
  if (!entries.some(item => item.isDirectory() && item.name === 'onnx')) return false
  return (await readdir(join(path, 'onnx'), { withFileTypes: true })).some(item => item.isFile() && item.name.endsWith('.onnx'))
}

/** On Windows fs.cp may round an NTFS timestamp to the next millisecond.
 * Readiness uses the truncated millisecond. Keep it stable for a complete
 * copy without modifying any readiness record or following nested links. */
async function verifyCopy(source: string, copy: string): Promise<void> {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const original = join(source, entry.name)
    const destination = join(copy, entry.name)
    const after = await lstat(destination)
    if (entry.isDirectory() && after.isDirectory()) {
      await verifyCopy(original, destination)
    } else if (entry.isFile() && after.isFile()) {
      const before = await lstat(original)
      if (!before.isFile() || before.size !== after.size) throw new Error('Model size changed during cache migration')
      const millis = Math.trunc(before.mtimeMs)
      if (Math.abs(millis - Math.trunc(after.mtimeMs)) === 1) {
        // Target the middle of the millisecond to avoid a second rounding error.
        await utimes(destination, after.atimeMs / 1000, (millis + 0.5) / 1000)
      }
    } else {
      throw new Error('Model cache contains a link or an unexpected file type')
    }
  }
}

/** Avoid following links inside a chosen root or moving a source into itself.
 * A cross-volume copy becomes visible only when the whole copy has finished. */
async function moveDirectory(source: string, destination: string): Promise<boolean> {
  if (await entryAt(destination)) return false
  try { await rename(source, destination) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    const temp = await mkdtemp(join(dirname(destination), '.dsh-model-move-'))
    // fs.cp with errorOnExist requires a nonexistent target, even when
    // copying a directory into an empty, newly created staging area.
    const payload = join(temp, 'model')
    try {
      await cp(source, payload, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true })
      await verifyCopy(source, payload)
      await rename(payload, destination)
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
    await rm(source, { recursive: true })
  }
  return true
}

export async function migrateLocalCacheFiles(from: string, to: string): Promise<number> {
  await mkdir(to, { recursive: true })
  if (!await entryAt(from)) return 0
  const [origin, target] = await Promise.all([realpath(from), realpath(to)])
  if (relative(origin, target) === '') return 0
  if (['.dsh-tokenizers', '.staging', '.rerank-staging', 'ocr'].some(part => contains(join(origin, part), target))) {
    throw new Error('Choose a cache outside managed model and temporary directories')
  }
  if (contains(origin, target)) {
    const parts = relative(origin, target).split(sep)
    for (let count = 1; count <= Math.min(parts.length, 2); count++) {
      if (await isModel(join(origin, ...parts.slice(0, count)))) throw new Error('Cannot move the cache into an installed model')
    }
  }
  await mergeModelRegistrations(origin, target)
  let moved = 0
  for (const entry of await readdir(origin, { withFileTypes: true })) {
    const tokenizers = entry.name === '.dsh-tokenizers'
    if (!entry.isDirectory() || (!tokenizers && entry.name.startsWith('.'))) continue
    const source = join(origin, entry.name)
    const dest = join(target, entry.name)
    if (contains(source, target) || contains(dest, origin)) continue
    if (!tokenizers && (entry.name === 'ocr' || await isModel(source))) {
      if (await moveDirectory(source, dest)) moved++
      continue
    }
    const before = moved
    for (const child of await readdir(source, { withFileTypes: true })) {
      if (!child.isDirectory() || child.name.startsWith('.')) continue
      const candidate = join(source, child.name)
      if (!await isModel(candidate, tokenizers)) continue
      const existing = await entryAt(dest)
      if (existing && !existing.isDirectory()) throw new Error('Local model destination is a file or link')
      await mkdir(dest, { recursive: true })
      if (await moveDirectory(candidate, join(dest, child.name))) moved++
    }
    // Only remove empty owner directories. Existing user files stay in place.
    if (moved > before) await rmdir(source).catch(() => {})
  }
  return moved
}
