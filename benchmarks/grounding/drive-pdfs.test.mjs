import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, relative, sep } from 'node:path'
import { PDFDocument } from 'mupdf'
import { test } from 'vitest'
import { visitDriveRecords } from './cases.mjs'
import { prepareDrivePdfs } from './drive-pdfs.mjs'

test('all source records survive a PDF round trip and can be scattered without title collisions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kb-drive-pdfs-'))
  const root = join(home, 'native')
  try {
    const records = new Map()
    await visitDriveRecords((source, text) => records.set(source, text))
    const { files } = await prepareDrivePdfs(root)
    await assert.rejects(prepareDrivePdfs(root), { code: 'EEXIST' })
    assert.deepEqual(JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')), { files })
    assert.equal(files.length, 96)
    assert.equal(new Set(files.map(({ file }) => posix.basename(file).toLowerCase())).size, 96)
    assert.deepEqual(new Set(files.map(({ source }) => source)), new Set(records.keys()))

    const entries = await readdir(join(root, 'drive'), { recursive: true, withFileTypes: true })
    const paths = entries.filter(e => !e.isDirectory()).map(e => relative(root, join(e.parentPath, e.name)).split(sep).join('/'))
    assert.deepEqual(paths.sort(), files.map(row => row.file).sort())
    for (const { file, source, title, sha256 } of files) {
      assert.equal(posix.dirname(file), posix.dirname(source))
      assert.equal(posix.basename(file), title + '.pdf')
      assert.ok(title.endsWith(posix.basename(source, '.md')))
      const bytes = await readFile(join(root, file))
      assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256)
      const doc = new PDFDocument(bytes)
      try {
        assert.equal(doc.countPages(), 1)
        assert.equal(doc.getMetaData('info:Title'), title)
        const page = doc.loadPage(0)
        const text = page.toStructuredText()
        try { assert.equal(text.asText().trim().replace(/\s+/g, ' '), records.get(source), file) }
        finally { text.destroy(); page.destroy() }
      } finally {
        doc.destroy()
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)
