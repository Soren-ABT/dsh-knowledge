import { modelArtifactFingerprint } from './model-fingerprint.js'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface ModelCopy {
  readonly source: string
  readonly relative: string
  readonly signature: string
}
export interface ModelGroup {
  readonly name: string
  readonly directory: boolean
  readonly files: ModelCopy[]
}

export async function info(path: string) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}
export async function stamp(path: string): Promise<string> {
  const file = await info(path)
  if (!file?.isFile() || await realpath(path) !== path) throw new Error('Unsafe model source')
  return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join('/')
}
const identity = (entry: Awaited<ReturnType<typeof info>>) => entry && [entry.dev, entry.ino].join('/')
async function childDir(root: string, path: string): Promise<void> {
  let parent = root
  for (const name of relative(root, path).split(sep).filter(Boolean)) {
    if (name === '..') throw new Error('Unsafe model destination')
    parent = join(parent, name)
    await mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await info(parent))?.isDirectory()) throw new Error('Unsafe directory in model destination')
  }
}
async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

/** Return false when this filesystem cannot flush directories. Data I/O
 * errors still stop the switch. The caller retains originals on a false result. */
async function syncPath(path: string, directory: boolean): Promise<boolean> {
  try {
    // Windows FlushFileBuffers needs write access to the staged file.
    const handle = await open(path, process.platform === 'win32' && !directory ? 'r+' : 'r')
    try { await handle.sync() } finally { await handle.close() }
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (directory && (['EACCES', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')
      || (process.platform === 'win32' && ['EISDIR', 'EPERM', 'EACCES'].includes(code ?? '')))) return false
    throw error
  }
}

/** Stage on the destination volume. SQLite's write lock is released by the OS
 * on process death. A durable plan identifies the exact inode of each staged
 * model, including one renamed into its destination just before a crash. */
export async function copyModelGroups(root: string, target: string, groups: ModelGroup[], commit: () => Promise<void>, ancestor: string): Promise<boolean> {
  if (!groups.length) { await commit(); return true }
  const directory = join(target, '.dsh-model-migrations')
  await childDir(target, directory)
  const path = join(directory, 'journal.sqlite')
  const entry = await info(path)
  if (entry && !entry.isFile()) throw new Error('Unsafe model migration journal')
  const db = new DatabaseSync(path)
  let stage: string | undefined, switched = false
  let handles: string[] = []
  const parts = (i: number) => join(stage!, String(i))
  const promoted: number[] = []
  let durable = true
  // The cache root may itself have just been created recursively.
  const directories = new Set<string>()
  const registerParents = (dir: string) => {
    while (!directories.has(dir)) {
      directories.add(dir)
      if (dir === ancestor || dirname(dir) === dir) break
      dir = dirname(dir)
    }
  }
  const flushDirectories = async () => {
    for (const dir of [...directories].sort((a,b) => b.length - a.length)) {
      if (!await syncPath(dir, true)) durable = false
    }
    directories.clear()
  }
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE')
    const app = Number(db.prepare('PRAGMA application_id').get()?.application_id)
    if (app !== 1262636365) {
      if (app || db.prepare('SELECT name FROM sqlite_master LIMIT 1').get()) throw new Error('Unrecognized model migration journal')
      db.exec('PRAGMA application_id=1262636365; CREATE TABLE plan(source TEXT PRIMARY KEY, token TEXT NOT NULL, signature TEXT NOT NULL, handles TEXT NOT NULL)')
    }
    const signature = createHash('sha256').update(JSON.stringify(groups)).digest('hex')
    const lookup = db.prepare('SELECT token, signature, handles FROM plan WHERE source=?')
    let prior = lookup.get(root)
    if (!prior) {
      for (const group of groups) {
        await childDir(target, dirname(join(target, group.name)))
        if (await info(join(target, group.name))) throw new Error('Model destination already exists: ' + group.name)
      }
      // Reserve one private path durably before creating anything beneath it.
      // A failure during initialization reuses the same empty stage on retry.
      const token = randomUUID()
      db.prepare('INSERT INTO plan VALUES (?,?,?,?)').run(root, token, signature, '[]')
      db.exec('COMMIT; BEGIN IMMEDIATE')
      prior = lookup.get(root)
      if (prior?.token !== token) throw new Error('Concurrent model migration')
    }
    if (prior.signature !== signature || typeof prior.token !== 'string' || !/^[0-9a-f-]{36}$/.test(prior.token)) {
      throw new Error('The source changed after an interrupted migration. Its original files have been retained.')
    }
    const token = prior.token
    stage = join(directory, token)
    handles = JSON.parse(String(prior.handles))
    if (!Array.isArray(handles) || (handles.length && handles.length !== groups.length)
      || !handles.every(id => typeof id === 'string' && /^\d+\/\d+$/.test(id))) throw new Error('Invalid migration journal')
    if (!handles.length) {
      await mkdir(stage, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      if (!(await info(stage))?.isDirectory() || await realpath(stage) !== stage) throw new Error('Unsafe migration staging directory')
      const expected = new Set(groups.map((_, i) => String(i)))
      if ((await readdir(stage)).some(name => !expected.has(name))) throw new Error('Unrecognized staged content')
      for (const [i, group] of groups.entries()) {
        const path = parts(i)
        if (group.directory) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
        else await writeFile(path, '', { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error })
        const file = await info(path)
        if (await realpath(path) !== path || (group.directory ? !file?.isDirectory() || (await readdir(path)).length > 0
          : !file?.isFile() || file.size !== 0n || file.nlink !== 1n)) throw new Error('Unsafe incomplete migration stage')
        handles.push(identity(file)!)
        if (group.directory) registerParents(path)
        else await syncPath(path, false)
      }
      registerParents(stage)
      await flushDirectories()
      db.prepare('UPDATE plan SET handles=? WHERE source=? AND token=?').run(JSON.stringify(handles), root, token)
      db.exec('COMMIT; BEGIN IMMEDIATE')
      if (lookup.get(root)?.token !== token) throw new Error('Concurrent model migration')
    }
    if (!(await info(stage))?.isDirectory() || await realpath(stage) !== stage) throw new Error('Unsafe migration staging directory')
    for (const [i, group] of groups.entries()) {
      const dest = join(target, group.name)
      await childDir(target, dirname(dest))
      const installed = await info(dest)
      if (installed && identity(installed) !== handles[i]) throw new Error('Model destination already exists: ' + group.name)
      const base = installed ? dest : parts(i)
      const inode = await info(base)
      if (identity(inode) !== handles[i] || (group.directory ? !inode?.isDirectory() : !inode?.isFile())) throw new Error('Staged model identity changed')
      for (const file of group.files) {
        if (await stamp(file.source) !== file.signature) throw new Error('Model source changed during migration')
        const copy = group.directory ? join(base, file.relative) : base
        const original = await stat(file.source)
        if (installed) {
          if (await realpath(copy) !== copy || !(await info(copy))?.isFile() || (await stat(copy)).size !== original.size
            || await digest(copy) !== await digest(file.source)) throw new Error('Previously copied model changed')
        } else {
          if (group.directory) await childDir(base, dirname(copy))
          const old = await info(copy)
          if (old && (!old.isFile() || old.nlink !== 1n)) throw new Error('Unsafe staged model file')
          if (group.directory) await copyFile(file.source, copy)
          else await writeFile(copy, await readFile(file.source))
          // Both readiness manifests use whole milliseconds. The midpoint is
          // stable across the sub-millisecond rounding used by utimes.
          await utimes(copy, original.atimeMs / 1000, (Math.trunc(original.mtimeMs) + .5) / 1000)
        }
        await syncPath(copy, false)
        registerParents(dirname(copy))
        if (Math.trunc((await stat(copy)).mtimeMs) !== Math.trunc(original.mtimeMs)) throw new Error('Target could not retain the validated model timestamp')
      }
      if (group.directory) for (const marker of ['.dsh-embedding-ready.json', '.dsh-rerank-ready.json']) {
        if (!group.files.some(file => file.relative === marker)) continue
        let saved: { fingerprint?: unknown } | null
        try { saved = JSON.parse(await readFile(join(base, marker), 'utf8')) } catch { continue }
        if (typeof saved?.fingerprint !== 'string') continue
        const source = await modelArtifactFingerprint(join(root, group.name), marker)
        if (saved.fingerprint !== source.fingerprint) continue
        const copied = await modelArtifactFingerprint(base, marker)
        if (saved.fingerprint !== copied.fingerprint) throw new Error('Validated model includes additional files. Source retained: ' + group.name)
      }
    }
    await flushDirectories()
    for (const group of groups) for (const file of group.files) {
      if (await stamp(file.source) !== file.signature) throw new Error('Model changed during migration')
    }
    for (const [i, group] of groups.entries()) {
      const dest = join(target, group.name)
      await childDir(target, dirname(dest))
      registerParents(dirname(dest))
      const existing = await info(dest)
      if (existing) {
        if (identity(existing) !== handles[i]) throw new Error('Model destination changed during migration')
        continue
      }
      if (group.directory) await rename(parts(i), dest)
      else await link(parts(i), dest)
      promoted.push(i)
    }
    registerParents(stage)
    await flushDirectories()
    await commit()
    switched = true
    db.prepare('DELETE FROM plan WHERE source=?').run(root)
    db.exec('COMMIT')
  } catch (error) {
    // Keep private stages for a retry. Roll back only paths this invocation
    // promoted and only when their recorded identity is still intact.
    if (!switched) for (const i of promoted.reverse()) {
      const group = groups[i]!, dest = join(target, group.name)
      if (identity(await info(dest)) !== handles[i]) continue
      if (group.directory) await rename(dest, parts(i))
      else await unlink(dest)
    }
    throw error
  } finally { db.close() }
  if (switched && stage) {
    for (const [i, group] of groups.entries()) if (!group.directory) await unlink(parts(i)).catch(() => {})
    await rmdir(stage).catch(() => {})
  }
  return durable
}
