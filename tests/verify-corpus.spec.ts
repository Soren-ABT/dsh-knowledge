import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  const coverage = db.prepare("UPDATE document SET payload=json_set(payload, '$.processing.completeness', ?) WHERE id='doc'")
  coverage.run('partial')
  expect(run(1)).toMatchObject({ partialDocuments: 1, chunksWithoutVectors: 0 })
  coverage.run('unknown')
  expect(run(0)).toMatchObject({ partialDocuments: 0, unknownCoverage: 1 })
  coverage.run('complete')
  expect(run(0)).toMatchObject({ partialDocuments: 0, unknownCoverage: 0 })
  const change = db.prepare("UPDATE document SET payload = json_set(payload, '$.sourcePath', ?) WHERE id = 'doc'")
  change.run(source + '/./article.md')
  expect(run(0)).toMatchObject({ indexedFileDocuments: 1, missingDocuments: 0 })
  change.run(join(source, 'ARTICLE.md'))
  const windows = process.platform === 'win32'
  expect(run(windows ? 0 : 1)).toMatchObject({ missingDocuments: windows ? 0 : 1 })
  change.run(path)
  db.exec("UPDATE document SET payload=json_set(payload, '$.sharePointWithheld', 1) WHERE id='doc'")
  expect(run(1)).toMatchObject({ unfinishedDocuments: 1 })
  db.exec("UPDATE document SET payload=json_remove(payload, '$.sharePointWithheld') WHERE id='doc'")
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

it('checks the complete index snapshot in the selected profile and rejects empty scopes', () => {
  const home = mkdtempSync(join(tmpdir(), 'knowledge-index-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'storages'))
  const db = new DatabaseSync(join(home, 'storages', 'knowledge-chunks.sqlite'))
  onTestFinished(() => db.close())
  db.exec(`
    CREATE TABLE document(id TEXT, base_id TEXT, payload TEXT);
    CREATE TABLE chunk(doc_id TEXT, base_id TEXT, embedding BLOB);
    INSERT INTO document VALUES ('doc', 'test', '{"sourceType":"file","chunkCount":1}');
    INSERT INTO chunk VALUES ('doc', 'test', x'12345678');
  `)
  function run(status: number, base = 'test') {
    const result = spawnSync(process.execPath, ['scripts/verify-index.mjs', '', base],
      { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
    expect(result.status, result.stderr + result.stdout).toBe(status)
    return JSON.parse(result.stdout)
  }
  expect(run(0)).toMatchObject({ chunks: 1, chunksWithVectors: 1 })
  const coverage = db.prepare("UPDATE document SET payload=json_set(payload, '$.processing.completeness', ?) WHERE id='doc'")
  coverage.run('partial')
  expect(run(1)).toMatchObject({ partialDocuments: 1, chunksWithoutVectors: 0 })
  coverage.run('unknown')
  expect(run(0)).toMatchObject({ partialDocuments: 0, unknownCoverage: 1 })
  coverage.run('complete')
  expect(run(0)).toMatchObject({ partialDocuments: 0, unknownCoverage: 0 })
  db.exec("UPDATE document SET payload=json_set(payload, '$.sharePointDriveId', 'd', '$.sharePointReconciliation', 'epoch')")
  expect(run(0)).toMatchObject({ verificationScope: 'storedRows', graphDocuments: 1, publicationCheck: expect.stringContaining('deltaCommitted') })
  db.exec("UPDATE document SET payload=json_set(payload, '$.sharePointWithheld', 1)")
  expect(run(1)).toMatchObject({ unfinishedDocuments: 1, chunksWithVectors: 1 })
  db.exec("UPDATE document SET payload=json_remove(payload, '$.sharePointWithheld')")
  db.exec(`INSERT INTO document VALUES ('folder', 'test', '{"sourceType":"directory","chunkCount":7}')`)
  expect(run(1)).toMatchObject({ wrongChunkCounts: 1 })
  db.exec("DELETE FROM document WHERE id='folder'")
  expect(run(1, 'unknown')).toMatchObject({ documents: 0 })
  db.exec("UPDATE document SET payload=json_set(payload, '$.incomplete', 1)")
  expect(run(1)).toMatchObject({ unfinishedDocuments: 1 })
  db.exec("UPDATE document SET payload=json_remove(payload, '$.incomplete'); UPDATE chunk SET embedding=x''")
  expect(run(1)).toMatchObject({ chunksWithoutVectors: 1 })
  db.exec("INSERT INTO chunk VALUES ('doc', 'test', NULL), ('missing', 'test', x'12')")
  expect(run(1)).toMatchObject({ chunks: 3, chunksWithoutVectors: 3, wrongChunkCounts: 1, orphanChunks: 1 })
})

it('checks complete guide actions across parameter syntaxes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-guides-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'docs'))
  copyFileSync('scripts/check-guides.mjs', join(dir, 'scripts/check-guides.mjs'))
  for (const file of ['architecture', 'search-guide', 'retrieval-controls']) writeFileSync(join(dir, 'docs', file + '.md'), '')
  writeFileSync(join(dir, 'docs/FEATURES.md'), '`POST /knowledge/bases/:id/source-path`')
  function run(action: string, extra = '') {
    writeFileSync(join(dir, 'docs/it-runbook.md'), '`POST /knowledge/bases/{baseId}/' + action + '`\n' + extra)
    return spawnSync(process.execPath, ['scripts/check-guides.mjs'], { cwd: dir, encoding: 'utf8' })
  }
  expect(run('source-path').status).toBe(0)
  expect(run('source').stderr).toContain('Undocumented API')
  expect(run('source-path', '`scripts/check-guides.mjs`').status).toBe(0)
  for (const example of ['`scripts/missing.json`', '```sh\nbash scripts/missing.sh\n```', '`node ./scripts/missing.mjs`']) {
    expect(run('source-path', example).stderr).toContain('references a missing script scripts/missing')
  }
})
