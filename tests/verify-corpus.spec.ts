import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'

it('gates only the requested source tree and base on complete, published vectors', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-verify-')))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'storages'))
  const source = join(home, 'source')
  mkdirSync(source)
  const path = join(source, 'article.md')
  const db = new DatabaseSync(join(home, 'storages', 'knowledge-chunks.sqlite'))
  onTestFinished(() => db.close())
  db.exec(`
    CREATE TABLE document(id TEXT, base_id TEXT, payload TEXT);
    CREATE TABLE chunk(doc_id TEXT, base_id TEXT, embedding BLOB, embedding_model TEXT);
  `)
  const run = (status: number) => {
    const result = spawnSync(process.execPath, ['scripts/verify-corpus.mjs', source, 'target'],
      { env: { ...process.env, DSH_HOME: home, DSH_KNOWLEDGE_EXPECTED_ENCODER: 'local:expected' }, encoding: 'utf8' })
    expect(result.status, result.stderr + result.stdout).toBe(status)
    return JSON.parse(result.stdout)
  }
  expect(run(1)).toMatchObject({ files: 0 })
  writeFileSync(path, 'verified passage')
  const payload = JSON.stringify({ sourcePath: path, sourceHash: createHash('sha256').update('verified passage').digest('hex'), sourceType: 'file', chunkCount: 1 })
  const insert = db.prepare('INSERT INTO document VALUES (?, ?, ?)')
  insert.run('other', 'foreign', payload)
  expect(run(1)).toMatchObject({ missingDocuments: 1 })
  insert.run('doc', 'target', payload)
  db.exec("INSERT INTO chunk VALUES ('doc', 'foreign', x'01', NULL)")
  expect(run(1)).toMatchObject({ documentsWithoutChunks: 1, mismatchedCounts: 1 })
  db.exec("INSERT INTO chunk VALUES ('doc', 'target', x'', NULL)")
  expect(run(1)).toMatchObject({ chunksWithoutVectors: 1 })
  db.exec("UPDATE chunk SET embedding = x'0000803f'")
  expect(run(1)).toMatchObject({ malformedVectors: 1 })
  const vector = Buffer.alloc(4096)
  const set = db.prepare("UPDATE chunk SET embedding=? WHERE base_id = 'target'")
  vector.writeFloatLE(Number.NaN)
  set.run(vector)
  expect(run(1)).toMatchObject({ malformedVectors: 1 })
  vector.writeFloatLE(1)
  set.run(vector)
  expect(run(1)).toMatchObject({ wrongEncoder: 1 })
  db.exec("UPDATE chunk SET embedding_model='local:wrong'")
  expect(run(1)).toMatchObject({ wrongEncoder: 1 })
  db.exec("UPDATE chunk SET embedding_model='local:expected'")
  expect(run(0)).toMatchObject({ indexedFileDocuments: 1, wrongEncoder: 0 })
  writeFileSync(path, 'changed contents')
  expect(run(1)).toMatchObject({ staleSources: 1 })
  rmSync(path)
  expect(run(1)).toMatchObject({ unexpectedSources: 1 })
  writeFileSync(path, 'verified passage')
  db.exec("UPDATE document SET payload = json_set(payload, '$.incomplete', 1)")
  insert.run('copy', 'target', payload)
  expect(run(1)).toMatchObject({ duplicateSources: 1 })
  db.exec("DELETE FROM document WHERE id = 'copy'")
  expect(run(1)).toMatchObject({ unfinishedDocuments: 1 })
})
