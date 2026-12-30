#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { constants, createWriteStream, existsSync, realpathSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ownerLock = 'server-owner.sqlite'
const databaseName = 'knowledge-chunks.sqlite'
const catalogName = 'knowledge.json'
const receiptName = 'knowledge-store-owner.json'
const homeDir = 'profile'
const configName = 'kb-config.json'
const manifestName = 'manifest.json'
const omitted = new Set([ownerLock, ...['-journal', '-shm', '-wal'].map(suffix => ownerLock + suffix)])
const isMissing = error => error?.code === 'ENOENT'

function isTransientBackupFile(relPath) {
  if (omitted.has(relPath)) return true
  const name = basename(relPath)
  if (name.endsWith('-shm') || name.endsWith('.tmp')) return true
  if (relPath.startsWith('storages/knowledge-resume/') && (name.startsWith('.resume-') || name.startsWith('.guard-'))) return true
  return false
}

function inside(parent, child) {
  const rel = relative(parent, child)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function newDestination(path) {
  const candidate = resolve(path)
  return join(await realpath(dirname(candidate)), basename(candidate))
}

async function plainFile(path) {
  if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file at ${path}`)
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function jsonFile(path) {
  await plainFile(path)
  return JSON.parse(await readFile(path, 'utf8'))
}

function parseConfig(text) {
  const config = JSON.parse(text)
  if (!object(config) || typeof config.home !== 'string' || !config.home.trim()) {
    throw new Error('The standalone configuration must name its Knowledge home.')
  }
  return config
}

async function fsyncFile(path) {
  const handle = await open(path, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function digestFile(path, destination) {
  const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = await input.stat()
    if (!before.isFile()) throw new Error(`Expected a regular file at ${path}`)
    const digest = createHash('sha256')
    let size = 0
    const hash = bytes => { size += bytes.length; digest.update(bytes) }
    const data = input.createReadStream({ autoClose: false })
    if (destination) {
      const copy = new Transform({ transform(bytes, _encoding, done) { hash(bytes); done(null, bytes) } })
      await pipeline(data, copy, createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
      await fsyncFile(destination)
    } else {
      for await (const bytes of data) hash(bytes)
    }
    const after = await input.stat()
    if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`A backup input changed during the operation: ${path}`)
    }
    return { size, sha256: digest.digest('hex') }
  } finally { await input.close() }
}

/** Use names from the filesystem. Manifest paths are compared as data only. */
async function inventory(source, destination, prefix = '', { skip = () => false } = {}) {
  if (!(await lstat(source)).isDirectory()) throw new Error(`Expected a regular directory at ${source}`)
  const result = []
  async function visit(from, to, rel) {
    for (const name of (await readdir(from)).sort()) {
      const path = rel ? rel + '/' + name : name
      if (skip(path)) continue
      if (/[\\:*?"<>|\x00-\x1f]/u.test(name)) throw new Error(`Nonportable backup entry: ${path}`)
      const existing = join(from, name)
      const next = to ? join(to, name) : undefined
      const metadata = await lstat(existing)
      if (metadata.isDirectory()) {
        if (next) await mkdir(next, { mode: 0o700 })
        result.push({ path, directory: true })
        await visit(existing, next, path)
      } else if (metadata.isFile()) {
        result.push({ path, ...await digestFile(existing, next) })
      } else {
        throw new Error(`Links and special files are unsupported in a Knowledge backup: ${path}`)
      }
    }
  }
  await visit(source, destination, prefix)
  return result
}

async function writerGuard(home) {
  const path = join(home, ownerLock)
  try {
    await plainFile(path)
  } catch (error) {
    if (isMissing(error)) {
      throw new Error('The Knowledge home has not been initialized yet (missing server-owner.sqlite). Start the standalone server once before taking a backup.', { cause: error })
    }
    throw error
  }
  const lock = new DatabaseSync(path, { timeout: 0 })
  try {
    lock.exec('BEGIN IMMEDIATE')
    return () => lock.close()
  } catch (error) {
    lock.close()
    if (((error?.errcode ?? 0) & 0xff) === 5 || /database is locked/i.test(error?.message ?? '')) {
      throw new Error('The Knowledge home is locked. Stop the standalone server before taking a backup.', { cause: error })
    }
    throw error
  }
}

/** SQLite can recover journals and rebuild a WAL index in this private copy. */
async function inspectStore(home) {
  const storage = join(home, 'storages')
  const catalog = await jsonFile(join(storage, catalogName))
  const bases = catalog?.tables?.bases
  const catalogDocs = catalog?.tables?.documents
  if (catalog?.unit?.name !== 'knowledge' || !object(bases)) {
    throw new Error('The Knowledge catalog is incomplete or invalid.')
  }
  const receiptPath = join(storage, receiptName)
  const receipt = existsSync(receiptPath) ? await jsonFile(receiptPath) : undefined
  const identity = catalog?.global?.storageIdentity
  if (receipt !== undefined) {
    if (!/^[a-f\d]{32}$/.test(identity ?? '')
      || receipt?.version !== 1 || receipt?.database !== databaseName || receipt?.identity !== identity) {
      throw new Error('The Knowledge catalog and storage ownership receipt do not match.')
    }
  }
  const scratch = await mkdtemp(join(tmpdir(), 'kb-backup-check-'))
  try {
    const source = join(storage, databaseName)
    await plainFile(source)
    const target = join(scratch, databaseName)
    await copyFile(source, target)
    for (const suffix of ['-wal', '-journal']) {
      await copyFile(source + suffix, target + suffix).catch(error => { if (!isMissing(error)) throw error })
    }
    const db = new DatabaseSync(target)
    try {
      const rows = db.prepare('PRAGMA quick_check').all()
      if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('The Knowledge SQLite integrity check failed.')
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
      if (receipt !== undefined && tables.has('chunk_meta')) {
        if (db.prepare("SELECT value FROM chunk_meta WHERE key='storage-identity'").get()?.value !== identity) {
          throw new Error('The Knowledge database does not match its catalog and ownership receipt.')
        }
      }
      if (tables.has('document') && tables.has('passage_count_base')) {
        const missing = db.prepare(`
          SELECT base_id FROM document UNION SELECT base_id FROM passage_count_base
          UNION SELECT base_id FROM document_generation_stage UNION SELECT base_id FROM document_generation_commit
        `).all().filter(({ base_id }) => !Object.hasOwn(bases, base_id)
          && (!tables.has('chunk_meta') || !db.prepare('SELECT 1 FROM chunk_meta WHERE key = ?').get('remove-base:' + base_id)))
        if (missing.length) throw new Error('The Knowledge catalog is missing indexed bases.')
        const stranded = db.prepare(`
          SELECT base_id FROM passage_count_base UNION SELECT base_id FROM document_generation_stage
          UNION SELECT base_id FROM document_generation_commit EXCEPT SELECT base_id FROM document
        `).all()
        if (stranded.some(({ base_id }) => Object.hasOwn(bases, base_id))) {
          throw Error('Document metadata is empty for a base with saved passages or recovery records.')
        }
        const { documents, filesystemBindings, scheduledDirectories, externalOriginals } = db.prepare(`
          SELECT count(*) AS documents,
            count(*) FILTER (WHERE json_extract(payload,'$.sourcePath') IS NOT NULL) AS filesystemBindings,
            count(*) FILTER (WHERE json_extract(payload,'$.syncIntervalMinutes') > 0) AS scheduledDirectories,
            count(*) FILTER (WHERE json_extract(payload,'$.externalOriginal') = 1) AS externalOriginals
          FROM document
        `).get()
        const { passages } = db.prepare('SELECT coalesce(sum(n), 0) AS passages FROM passage_count_base').get()
        return { bases: Object.keys(bases).length, documents, passages, filesystemBindings, scheduledDirectories, externalOriginals }
      }
      // Upstream v0.6.2 layout: document metadata lives in knowledge.json (`tables.documents`),
      // and passages live in SQLite `chunk`.
      const docList = object(catalogDocs) ? Object.values(catalogDocs) : []
      const missing = db.prepare(`
        SELECT DISTINCT base_id FROM chunk
        UNION SELECT base_id FROM document_generation_stage
        UNION SELECT base_id FROM document_generation_commit
      `).all().filter(({ base_id }) => !Object.hasOwn(bases, base_id))
      if (missing.length) throw new Error('The Knowledge catalog is missing indexed bases.')
      const { passages } = db.prepare('SELECT count(*) AS passages FROM chunk').get()
      if (passages > 0 && docList.length === 0) {
        throw new Error('Document metadata is empty for a base with saved passages or recovery records.')
      }
      return {
        bases: Object.keys(bases).length,
        documents: docList.length,
        passages,
        filesystemBindings: docList.filter(doc => doc?.sourcePath != null).length,
        scheduledDirectories: docList.filter(doc => (doc?.syncIntervalMinutes ?? 0) > 0).length,
        externalOriginals: docList.filter(doc => doc?.externalOriginal === true).length,
      }
    } finally { db.close() }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

function same(expected, actual, message) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error(message)
}

async function readManifest(snapshot) {
  if (!(await lstat(snapshot)).isDirectory()) throw new Error('The backup must be a directory.')
  const manifest = await jsonFile(join(snapshot, manifestName))
  if (manifest?.format !== 'dsh-knowledge-offline-backup/1' || typeof manifest.sourceHome !== 'string'
    || !Array.isArray(manifest.inventory) || !object(manifest.counts)) {
    throw new Error('Unsupported or incomplete Knowledge backup manifest.')
  }
  return manifest
}

async function inspectSnapshot(snapshot, manifest) {
  const stored = await inventory(snapshot, undefined, '', { skip: path => path === manifestName })
  same(manifest.inventory, stored, 'Backup files do not match the manifest checksums or layout.')
  parseConfig(await readFile(join(snapshot, configName), 'utf8'))
  same(manifest.counts, await inspectStore(join(snapshot, homeDir)), 'Backup catalog and document counts do not match.')
}

export async function createBackup(configFile, destination) {
  await plainFile(configFile)
  const configContent = await readFile(configFile)
  const config = parseConfig(configContent.toString('utf8'))
  const sourceHome = await realpath(config.home)
  const target = await newDestination(destination)
  if (inside(sourceHome, target)) throw new Error('Choose a backup destination outside the Knowledge home.')
  const unlock = await writerGuard(sourceHome)
  try {
    await mkdir(target, { mode: 0o700 })
    try {
      const profile = join(target, homeDir)
      await mkdir(profile, { mode: 0o700 })
      await writeFile(join(target, configName), configContent, { flag: 'wx', mode: 0o600, flush: true })
      const files = await inventory(sourceHome, profile, homeDir, { skip: path => isTransientBackupFile(path.slice(homeDir.length + 1)) })
      const counts = await inspectStore(profile)
      const contents = [{ path: configName, ...await digestFile(join(target, configName)) },
        { path: homeDir, directory: true }, ...files]
      const manifest = { format: 'dsh-knowledge-offline-backup/1', createdAt: new Date().toISOString(), sourceHome, inventory: contents, counts }
      await writeFile(join(target, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
      return { backup: target, counts }
    } catch (error) {
      await rm(target, { recursive: true, force: true })
      throw error
    }
  } finally { unlock() }
}

export async function verifyBackup(snapshot) {
  const manifest = await readManifest(snapshot)
  await inspectSnapshot(snapshot, manifest)
  return { counts: manifest.counts, files: manifest.inventory.filter(entry => !entry.directory).length }
}

export async function restoreBackup(snapshot, destination) {
  const manifest = await readManifest(snapshot)
  const target = await newDestination(destination)
  if (inside(await realpath(snapshot), target) || (isAbsolute(manifest.sourceHome) && inside(manifest.sourceHome, target))) {
    throw new Error('Choose a restore destination outside the backup and original Knowledge home.')
  }
  await mkdir(target, { mode: 0o700 })
  try {
    const pending = await mkdtemp(join(target, '.restore-'))
    const contents = await inventory(snapshot, pending, '', { skip: path => path === manifestName })
    same(manifest.inventory, contents, 'Backup files do not match the manifest checksums or layout.')
    const config = parseConfig(await readFile(join(pending, configName), 'utf8'))
    const source = join(pending, homeDir)
    same(manifest.counts, await inspectStore(source), 'Restored catalog and document counts do not match.')
    const home = join(target, homeDir)
    const configPath = join(target, configName)
    // Generate a loopback validation profile. Keep the backed-up authentication
    // mode and runtime settings while withholding ingress and chat configuration.
    const validation = { home, host: '127.0.0.1', port: 0, knowledge: config.knowledge }
    const configStage = join(target, '.validation.json')
    await writeFile(configStage, JSON.stringify(validation, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    // The startup configuration becomes visible only after the store is complete.
    await rename(source, home)
    await rm(pending, { recursive: true, force: true })
    await rename(configStage, configPath)
    return { home, config: configPath, counts: manifest.counts }
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
}

// Some installers expose the executable through a symlink. Older Node
// versions can report the unresolved link in argv and its target in ESM.
if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))) {
  const [command, source, destination, ...rest] = process.argv.slice(2)
  try {
    if (rest.length || !source || (command === 'verify' ? destination : !destination)
      || !['backup', 'verify', 'restore'].includes(command)) {
      throw new Error('Usage: node deploy/backup.mjs backup <kb-config> <new-backup-dir> | verify <backup-dir> | restore <backup-dir> <new-restore-dir>')
    }
    const result = command === 'backup' ? await createBackup(source, destination)
      : command === 'verify' ? await verifyBackup(source) : await restoreBackup(source, destination)
    console.info(JSON.stringify(result))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
