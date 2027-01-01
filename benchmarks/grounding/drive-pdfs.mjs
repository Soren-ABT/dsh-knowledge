// Run with a new directory outside the library. Import only its drive/ subtree.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Font, PDFDocument } from 'mupdf'
import { visitDriveRecords } from './cases.mjs'

function recordPdf(title, text, fontBytes) {
  // Keep the title in the metadata. The only searchable text on the page
  // should be the source paragraph, including every date and amount.
  if (!/^[ -~]+$/.test(text)) throw Error('Unsupported record text in ' + title)
  const doc = new PDFDocument()
  const face = new Font('LiberationSans', fontBytes)
  try {
    const width = line => Array.from(line).reduce((sum, c) => sum + 13 * face.advanceGlyph(face.encodeCharacter(c)), 0)
    const lines = []
    let line = ''
    for (const word of text.split(' ')) {
      const next = line ? line + ' ' + word : word
      if (width(next) <= 360) line = next
      else {
        if (width(word) > 360) throw Error('Record word too wide in ' + title)
        lines.push(line)
        line = word
      }
    }
    lines.push(line)
    const height = 90 + 20 * lines.length
    const content = [
      '0.10 0.40 0.44 rg 36 ' + (height - 29) + ' 360 2 re f',
      '0.10 0.16 0.22 rg BT /F 13 Tf 20 TL 36 ' + (height - 40) + ' Td',
      ...lines.map(value => 'T* <' + Buffer.from(value, 'ascii').toString('hex') + '> Tj'),
      'ET',
    ]
    doc.setMetaData('info:Title', title)
    const resources = { Font: { F: doc.addSimpleFont(face) } }
    doc.insertPage(-1, doc.addPage([0, 0, 432, height], 0, resources, content.join('\n')))
    const bytes = doc.saveToBuffer('compress')
    try { return Buffer.from(bytes.asUint8Array()) }
    finally { bytes.destroy() }
  } finally {
    face.destroy()
    doc.destroy()
  }
}

export async function prepareDrivePdfs(root) {
  // Embed the glyphs to avoid substituted fonts in headless scan renderers.
  const fontBytes = await readFile(new URL(import.meta.resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf')))
  await mkdir(root, { mode: 0o700 })
  const files = []
  const titles = new Set()
  const options = { mode: 0o600, flag: 'wx' }
  await visitDriveRecords(async (source, text) => {
    // Retain the project identifier when files like Directory.md are scattered.
    const tag = source.match(/\/(FA-\d+)\//)?.[1]
    const title = (tag ? tag + ' ' : '') + posix.basename(source, '.md')
    if (titles.has(title)) throw Error('Duplicate drive PDF title: ' + title)
    titles.add(title)
    const file = posix.join(posix.dirname(source), title + '.pdf')
    const path = join(root, file)
    const bytes = recordPdf(title, text, fontBytes)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, bytes, options)
    files.push({ source, file, title, sha256: createHash('sha256').update(bytes).digest('hex') })
  })
  const manifest = { files }
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', options)
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node drive-pdfs.mjs NEW_DIRECTORY')
  const { files } = await prepareDrivePdfs(resolve(process.argv[2]))
  console.log('Wrote', files.length, 'PDFs to', join(process.argv[2], 'drive'))
}
