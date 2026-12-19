import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { importDemoPdfs } from '../demo-pdfs.mjs'
import { start } from '../server.mjs'

test('the offline sample opens genuine PDFs and a supplied directory replaces all examples', async t => {
  const root = await mkdtemp(join(tmpdir(), 'demo-pdf-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const app = await start({ home: join(root, 'profile'), port: 0, knowledge: { authMode: 'none' } })
  t.after(app.close)
  const kb = app.service
  assert.equal(await importDemoPdfs(kb), 3)
  const { hits } = await kb.search({ query: 'handover signed', mode: 'lexical' })
  const hit = hits[0]
  assert.equal(hit.documentTitle, 'Handover.pdf')
  const original = await kb.getCitationView(hit.docId, hit.chunkId, undefined, 'May 10, 2026')
  assert.equal(original.kind, 'pdf')
  assert.equal(original.page, 0)
  assert.ok(original.boxes.length > 0)

  await writeFile(join(root, 'notes.md'), 'ignore this file')
  await assert.rejects(importDemoPdfs(kb, root), /No PDF files/)
  const imported = []
  const stub = {
    createBase: async () => ({ id: 'trial' }),
    importFileFromPath: async (id, file) => imported.push([id, file]),
    waitForIdle: async () => {},
    listDocuments: () => [{ chunkCount: 2 }],
  }
  const path = join(root, 'chapter.PDF')
  await writeFile(path, 'directory selection only')
  assert.equal(await importDemoPdfs(stub, root), 1)
  assert.deepEqual(imported, [['trial', path]])
  stub.listDocuments = () => [{ chunkCount: 0 }]
  await assert.rejects(importDemoPdfs(stub, root), /Incomplete PDF import/)
})
