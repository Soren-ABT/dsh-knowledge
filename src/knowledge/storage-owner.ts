import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

interface Owner { version: 1; database: string; identity: string }
const receipt = 'knowledge-store-owner.json'
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'
async function readOwner(root: string): Promise<Owner | undefined> {
  const path = join(root, receipt)
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 2048) throw new Error('Invalid knowledge storage ownership record')
    const owner = JSON.parse(await readFile(path, 'utf8')) as Partial<Owner>
    if (owner.version !== 1 || typeof owner.database !== 'string' || basename(owner.database) !== owner.database
        || !/^[0-9a-f]{32}$/.test(owner.identity ?? '')) throw new Error('Invalid knowledge storage ownership record')
    return owner as Owner
  } catch (error) { if (absent(error)) return undefined; throw error }
}
async function claim(root: string, wanted: Owner): Promise<Owner> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const temp = join(root, receipt + '.' + randomUUID())
  const fd = await open(temp, 'wx', 0o600)
  try {
    try { await fd.writeFile(JSON.stringify(wanted) + '\n'); await fd.sync() } finally { await fd.close() }
    try { await link(temp, join(root, receipt)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    return (await readOwner(root))!
  } finally { await unlink(temp).catch(() => {}) }
}
async function hasMaterial(root: string): Promise<boolean> {
  for (const name of ['knowledge-raw', 'knowledge-artifacts']) {
    try { if ((await readdir(join(root, name))).length) return true }
    catch (error) { if (!absent(error)) throw error }
  }
  return false
}

// A pre-journal directory job has no database identity. Only the primary
// store in the profile's storage directory may adopt it, and only if there
// is no competing knowledge database alongside it.
export async function soleProfileStore(home: string, database: string, material?: string): Promise<boolean> {
  if (!material) return false
  const dir = await realpath(join(home, 'storages'))
  const path = await realpath(database)
  return material === dir && dirname(path) === dir && !await otherKnowledgeFile(dir, basename(path))
}

async function otherKnowledgeFile(dir: string, own: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === own || /-(shm|wal|journal)$/.test(entry.name)) continue
    const path = join(dir, entry.name)
    const file = await open(path, 'r')
    const magic = Buffer.alloc(16)
    try { await file.read(magic, 0, 16, 0) } finally { await file.close() }
    if (magic.toString('latin1') !== 'SQLite format 3\0') continue
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('chunk','chunk_bundles','document_generation_stage') LIMIT 1").get()) return true
    } finally { db.close() }
  }
  return false
}

/** Preserve a legacy store's material paths while isolating additional
 * databases placed in the same directory. A copied or replaced database
 * cannot silently claim another library's originals. */
export async function materialRoot(path: string, identity: string, populated: boolean): Promise<string> {
  const canonical = await realpath(path), dir = dirname(canonical), database = basename(canonical)
  const wanted: Owner = { version: 1, database, identity }
  const conflict = () => new Error('Knowledge storage ownership does not match this database. Restore its database, originals, artifacts and ownership record together in a separate directory.')
  let owner = await readOwner(dir)
  if (!owner) {
    if (await hasMaterial(dir) && (!populated || await otherKnowledgeFile(dir, database))) throw conflict()
    owner = await claim(dir, wanted)
  }
  if (owner.database === database) {
    if (owner.identity !== identity) throw conflict()
    return dir
  }
  const root = join(dir, 'knowledge-stores', createHash('sha256').update(database).digest('hex'))
  let secondary = await readOwner(root)
  if (!secondary) {
    if (populated || await hasMaterial(root)) throw conflict()
    secondary = await claim(root, wanted)
  }
  if (secondary.identity !== identity || secondary.database !== database) throw conflict()
  return root
}
