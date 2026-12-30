import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PDFDocument, Font } from 'mupdf'
import { start } from '../server.mjs'

const cli = fileURLToPath(new URL('../backup.mjs', import.meta.url))
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: 'pipe' }))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function samplePdfBytes() {
  const doc = new PDFDocument()
  const face = new Font('Helvetica')
  try {
    const font = doc.addSimpleFont(face)
    const content = 'BT /F 12 Tf 64 700 Td (Black holes and event horizons in general relativity.) Tj ET'
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, { Font: { F: font } }, content))
    const buf = doc.saveToBuffer()
    try { return Buffer.from(buf.asUint8Array()) }
    finally { buf.destroy() }
  } finally {
    face.destroy()
    doc.destroy()
  }
}

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-backup-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function search(origin, baseId) {
  const response = await fetch(origin + '/knowledge/search', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
    body: JSON.stringify({ baseId, query: 'black holes event horizons', mode: 'lexical' }),
  })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.ok(result.value.hits.length)
  return result.value.hits[0]
}

test('offline backup refuses a running writer and restores counts, raw PDF, and WAL', async t => {
  const root = await temporary(t)
  const home = join(root, 'kb')
  const configFile = join(root, 'kb.json')
  const backupPath = join(root, 'backup')
  const restoredPath = join(root, 'restored')
  const config = { home, port: 0, knowledge: { authMode: 'none', embeddingProvider: 'none' } }
  await writeFile(configFile, JSON.stringify(config))
  const original = await start(config)
  const pdf = samplePdfBytes()
  let id, before
  try {
    const base = await original.service.createBase({ name: 'Saved evidence' })
    id = base.id
    await original.service.addFileDocument({ baseId: id, fileName: 'evidence.pdf', contentBase64: pdf.toString('base64') })
    assert.throws(() => command('backup', configFile, backupPath), /locked/)
    await assert.rejects(stat(backupPath), { code: 'ENOENT' })
    await original.service.waitForIdle()
    before = await search(original.origin, id)
  } finally { await original.close() }

  // Leave a committed WAL behind, as an offline recovery may.
  const relativeDb = join('storages', 'knowledge-chunks.sqlite')
  const sourceDb = join(home, relativeDb)
  execFileSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS wal_marker (k TEXT PRIMARY KEY, v TEXT); INSERT OR REPLACE INTO wal_marker VALUES ('backup-fixture-wal','committed')")
    process.exit(0)
  `, sourceDb])
  const wal = await readFile(sourceDb + '-wal')
  assert.ok(wal.length > 0)

  const saved = command('backup', configFile, backupPath)
  assert.equal(saved.counts.bases, 1)
  assert.equal(saved.counts.documents, 1)
  assert.ok(saved.counts.passages > 0)
  assert.deepEqual(await readFile(join(backupPath, 'profile', relativeDb + '-wal')), wal)

  const verification = command('verify', backupPath)
  assert.deepEqual(verification.counts, saved.counts)
  assert.ok(verification.files >= 4)

  const restored = command('restore', backupPath, restoredPath)
  assert.deepEqual(restored.counts, saved.counts)
  assert.deepEqual(await readFile(join(restored.home, relativeDb + '-wal')), wal)
  assert.throws(() => command('restore', backupPath, restoredPath), /EEXIST/)

  const recovered = await start(JSON.parse(await readFile(restored.config, 'utf8')))
  try {
    await recovered.service.waitForIdle()
    const hit = await search(recovered.origin, id)
    assert.equal(hit.docId, before.docId)
    const response = await fetch(`${recovered.origin}/knowledge/documents/${encodeURIComponent(hit.docId)}/raw`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    assert.equal(sha256(Buffer.from(await response.arrayBuffer())), sha256(pdf))
    assert.equal(recovered.service.listDocuments(id).length, 1)
    const db = new DatabaseSync(join(restored.home, relativeDb), { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT v FROM wal_marker WHERE k='backup-fixture-wal'").get().v, 'committed')
    } finally { db.close() }
  } finally { await recovered.close() }

  assert.deepEqual(await readFile(sourceDb + '-wal'), wal)
  assert.deepEqual(command('verify', backupPath), verification)

  // Clearing catalog documents while chunks remain must be rejected.
  const catalogPath = join(home, 'storages', 'knowledge.json')
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
  catalog.tables.documents = {}
  await writeFile(catalogPath, JSON.stringify(catalog))
  assert.throws(() => command('backup', configFile, join(root, 'lost-rows')), /Document metadata is empty/)
})

test('rejects a tampered or partial backup and leaves an existing target intact', async t => {
  const root = await temporary(t)
  const home = join(root, 'kb')
  const configFile = join(root, 'kb.json')
  const config = { home, port: 0, knowledge: { authMode: 'none' } }
  await writeFile(configFile, JSON.stringify(config))
  const instance = await start(config)
  await instance.service.createBase({ name: 'Fixture base' })
  await instance.close()
  const backupPath = join(root, 'backup')
  const broken = join(root, 'missing-catalog')
  const target = join(root, 'target')
  assert.throws(() => command('backup', configFile, join(home, 'bad-backup')), /outside/)
  command('backup', configFile, backupPath)
  await cp(backupPath, broken, { recursive: true })
  await rm(join(broken, 'profile', 'storages', 'knowledge.json'))
  assert.throws(() => command('verify', broken), /manifest/)
  assert.throws(() => command('restore', broken, target), /manifest/)
  await assert.rejects(stat(target), { code: 'ENOENT' })
  // Tamper with a backed-up file and verify checksum rejection.
  await cp(join(backupPath, 'profile', 'storages', 'knowledge.json'), join(broken, 'profile', 'storages', 'knowledge.json'))
  await writeFile(join(broken, 'profile', 'storages', 'knowledge.json'), '{"tampered":true}')
  assert.throws(() => command('restore', broken, target), /checksums/)
  await mkdir(target)
  const keep = join(target, 'keep.txt')
  await writeFile(keep, 'existing state')
  assert.throws(() => command('restore', backupPath, target), /EEXIST/)
  assert.equal(await readFile(keep, 'utf8'), 'existing state')
})

test('backup invoked through a symlink executes the command', { skip: process.platform === 'win32' }, async t => {
  const root = await temporary(t)
  const link = join(root, 'backup.mjs')
  await symlink(cli, link)
  assert.throws(() => execFileSync(process.execPath, [link], { stdio: 'pipe' }), /Usage: node deploy\/backup/)
})
