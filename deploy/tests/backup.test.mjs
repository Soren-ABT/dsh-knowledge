import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from '../server.mjs'

const cli = fileURLToPath(new URL('../backup.mjs', import.meta.url))
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: 'pipe' }))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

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

test('offline backup refuses a running writer and restores counts, published PDF and the saved job', async t => {
  const root = await temporary(t)
  const home = join(root, 'kb')
  const configFile = join(root, 'kb.json')
  const backupPath = join(root, 'backup')
  const restoredPath = join(root, 'restored')
  const incoming = join(root, 'unfinished-import')
  const config = { home, port: 0, knowledge: { authMode: 'none', embeddingProvider: 'none' } }
  await writeFile(configFile, JSON.stringify(config))
  await mkdir(incoming)
  await writeFile(join(incoming, 'pending.md'), '# Pending import\n\nThis file must await rebinding.')
  const original = await start(config)
  const pdf = await readFile(new URL('../../tests/fixtures/citation-page.pdf', import.meta.url))
  const jobId = 'backup-fixture-pending'
  let id, before
  try {
    const base = await original.service.createBase({ name: 'Saved evidence' })
    id = base.id
    await original.service.addFileDocument({ baseId: id, fileName: 'evidence.pdf', contentBase64: pdf.toString('base64') })
    assert.throws(() => command('backup', configFile, backupPath), /locked/)
    await assert.rejects(stat(backupPath), { code: 'ENOENT' })
    await original.service.waitForIdle()
    before = await search(original.origin, id)
    assert.match(before.citationPath, /\/raw\?/)
    await original.service.resumeStore.remember({ jobId, baseId: id, path: incoming, kind: 'flat' })
  } finally { await original.close() }

  // The fixture leaves a committed WAL behind, as an offline recovery may.
  const relativeDb = join('storages', 'knowledge-chunks.sqlite')
  const sourceDb = join(home, relativeDb)
  execFileSync(process.execPath, ['-e', `
    const {DatabaseSync}=require('node:sqlite')
    const db=new DatabaseSync(process.argv[1])
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO chunk_meta VALUES ('backup-fixture-wal','committed')")
    process.exit(0)
  `, sourceDb])
  const wal = await readFile(sourceDb + '-wal')
  assert.ok(wal.length > 0)
  const jobPath = join('storages', 'knowledge-resume', jobId + '.json')
  const originalJob = await readFile(join(home, jobPath))
  const saved = command('backup', configFile, backupPath)
  assert.equal(saved.counts.bases, 1)
  assert.equal(saved.counts.documents, 1)
  assert.ok(saved.counts.passages > 0)
  assert.deepEqual(await readFile(join(backupPath, 'profile', relativeDb + '-wal')), wal)
  const verification = command('verify', backupPath)
  assert.deepEqual(verification.counts, saved.counts)
  assert.ok(verification.files > 6)
  const restored = command('restore', backupPath, restoredPath)
  assert.deepEqual(restored.counts, saved.counts)
  assert.deepEqual(await readFile(join(restored.home, jobPath)), originalJob)
  assert.deepEqual(await readFile(join(restored.home, relativeDb + '-wal')), wal)
  assert.equal(JSON.parse(originalJob).store.home, home)
  assert.throws(() => command('restore', backupPath, restoredPath), /EEXIST/)

  const recovered = await start(JSON.parse(await readFile(restored.config, 'utf8')))
  try {
    await recovered.service.waitForIdle()
    const hit = await search(recovered.origin, id)
    assert.equal(hit.docId, before.docId)
    assert.equal(hit.citationPath, before.citationPath)
    const response = await fetch(new URL(before.citationPath, recovered.origin))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    assert.equal(sha256(Buffer.from(await response.arrayBuffer())), sha256(pdf))
    const indexed = new URL(hit.citationPath, recovered.origin)
    indexed.pathname = indexed.pathname.replace('/raw', '/text-window')
    const indexedText = await (await fetch(indexed)).json()
    assert.match(indexedText.value.text, /black holes and event horizons/)
    assert.equal(recovered.service.listDocuments(id).length, 1)
    assert.equal(await recovered.service.resumeStore.owned(jobId), undefined)
    const db = new DatabaseSync(join(restored.home, relativeDb), { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT value FROM chunk_meta WHERE key='backup-fixture-wal'").get().value, 'committed')
    } finally { db.close() }
  } finally { await recovered.close() }
  assert.deepEqual(await readFile(join(restored.home, jobPath)), originalJob)
  assert.deepEqual(await readFile(join(home, jobPath)), originalJob)
  assert.deepEqual(await readFile(sourceDb + '-wal'), wal)
  assert.deepEqual(command('verify', backupPath), verification)
  const damaged=new DatabaseSync(sourceDb)
  try {damaged.exec('DELETE FROM document')} finally {damaged.close()}
  assert.throws(()=>command('backup',configFile,join(root,'lost-rows')),/Document metadata is empty/)
})

test('rejects a tampered or partial backup and leaves an existing target intact', async t => {
  const root = await temporary(t)
  const home = join(root, 'kb')
  const configFile = join(root, 'kb.json')
  const config = { home, port: 0, knowledge: { authMode: 'none' } }
  await writeFile(configFile, JSON.stringify(config))
  const instance = await start(config)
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
  const tampered = join(broken, 'profile', 'storages', 'knowledge-store-owner.json')
  await cp(join(backupPath, 'profile', 'storages', 'knowledge.json'), join(broken, 'profile', 'storages', 'knowledge.json'))
  const oldReceipt = await readFile(tampered)
  await writeFile(tampered, oldReceipt.toString().replace(/"identity":"[a-f\d]+"/, '"identity":"00000000000000000000000000000000"'))
  assert.throws(() => command('restore', broken, target), /checksums/)
  await mkdir(target)
  const keep = join(target, 'keep.txt')
  await writeFile(keep, 'existing state')
  assert.throws(() => command('restore', backupPath, target), /EEXIST/)
  assert.equal(await readFile(keep, 'utf8'), 'existing state')
})
